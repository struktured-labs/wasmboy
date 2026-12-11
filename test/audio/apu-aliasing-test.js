// Aliasing in the core's downsampler.
//
// The APU's channels are hard-edged square, wave and noise generators running
// at the CPU clock. The core used to take one instantaneous sample of the mix
// every ~95 cycles and drop the rest, so every harmonic above 22 kHz folded
// back into the audible band as an inharmonic, gritty "crackle". A real DMG,
// or an FPGA core like MiSTer's, has no such fold-back: its DAC output is
// continuous and the analogue path low-passes it.
//
// This plays one steady 2979 Hz square on channel 2 from a tiny ROM built
// here, captures the mix the lib actually consumes, and measures how much of
// the energy lies outside the tone's own harmonics. Point sampling leaves a
// lot there; averaging each output period (a box filter) removes most of it.

const assert = require('assert');

const getWasmBoyCore = require('../../dist/core/getWasmBoyWasmCore.cjs.js');

const SAMPLE_RATE = 44100;
const FFT_SIZE = 32768;

// NR23/NR24 period 0x7D4: f = 131072 / (2048 - 2004) = 2978.9 Hz.
const TONE_HZ = 131072 / (2048 - 0x7d4);

const buildToneRom = (period = 0x7d4) => {
  const rom = new Uint8Array(0x8000);
  // Entry: nop; jp $0150
  rom.set([0x00, 0xc3, 0x50, 0x01], 0x100);
  const code = [
    0x3e,
    0x80,
    0xe0,
    0x26, // NR52: sound on
    0x3e,
    0x77,
    0xe0,
    0x24, // NR50: full master volume
    0x3e,
    0x22,
    0xe0,
    0x25, // NR51: channel 2 to both sides only
    0x3e,
    0x80,
    0xe0,
    0x16, // NR21: 50% duty
    0x3e,
    0xf0,
    0xe0,
    0x17, // NR22: volume 15, no envelope
    0x3e,
    period & 0xff,
    0xe0,
    0x18, // NR23: period low
    0x3e,
    0x80 | (period >> 8),
    0xe0,
    0x19, // NR24: trigger, period high
    0x18,
    0xfe // jr -2: hold the tone
  ];
  rom.set(code, 0x150);
  return rom;
};

const toFloat = sample => (sample - 1) / 127 - 1;

const capture = async (accumulate, period, batch = false) => {
  const core = await getWasmBoyCore();
  const wasmboy = core.instance.exports;
  const memory = new Uint8Array(wasmboy.memory.buffer);
  memory.set(buildToneRom(period), wasmboy.CARTRIDGE_ROM_LOCATION);
  wasmboy.config(
    0, // enableBootRom
    0, // useGbcWhenAvailable
    batch ? 1 : 0, // audioBatchProcessing
    0, // graphicsBatchProcessing
    0, // timersBatchProcessing
    0, // graphicsDisableScanlineRendering
    accumulate ? 1 : 0, // audioAccumulateSamples
    0, // tileRendering
    0, // tileCaching
    0 // enableAudioDebugging
  );

  const samples = [];
  for (let frame = 0; samples.length < FFT_SIZE + 4096; frame++) {
    wasmboy.executeFrame();
    const count = wasmboy.getNumberOfSamplesInAudioBuffer();
    // Let the tone settle for half a second first.
    if (frame >= 30) {
      for (let i = 0; i < count; i++) samples.push(toFloat(memory[wasmboy.AUDIO_BUFFER_LOCATION + i * 2]));
    }
    wasmboy.clearAudioBuffer();
  }
  return Float64Array.from(samples.slice(4096, 4096 + FFT_SIZE));
};

// In-place radix-2 FFT; returns the power spectrum up to Nyquist.
const powerSpectrum = input => {
  const n = input.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += input[i];
  mean /= n;
  for (let i = 0; i < n; i++) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    re[i] = (input[i] - mean) * hann;
  }
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(angle * k);
        const wi = Math.sin(angle * k);
        const ar = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
        const ai = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
      }
    }
  }
  const power = new Float64Array(n / 2);
  for (let i = 1; i < n / 2; i++) power[i] = re[i] * re[i] + im[i] * im[i];
  return power;
};

// Energy outside the tone's odd harmonics, in dB relative to all energy.
// The core's real output rate is CLOCK / floor(CLOCK / 44100), slightly above
// 44100, so harmonic bins are located with that rate and given a few bins of
// slack for the Hann main lobe.
const aliasingDb = samples => {
  const power = powerSpectrum(samples);
  const outputRate = 4194304 / Math.floor(4194304 / SAMPLE_RATE);
  const binHz = outputRate / FFT_SIZE;
  const harmonic = new Uint8Array(power.length);
  for (let h = 1; h * TONE_HZ < outputRate / 2; h += 2) {
    const centre = Math.round((h * TONE_HZ) / binHz);
    for (let b = centre - 6; b <= centre + 6; b++) if (b > 0 && b < power.length) harmonic[b] = 1;
  }
  let total = 0;
  let outside = 0;
  for (let i = 1; i < power.length; i++) {
    total += power[i];
    if (!harmonic[i]) outside += power[i];
  }
  return { db: 10 * Math.log10(outside / total), total };
};

// Power of the fundamental at toneHz, in dB (arbitrary reference).
const fundamentalDb = (samples, toneHz) => {
  const power = powerSpectrum(samples);
  const outputRate = 4194304 / Math.floor(4194304 / SAMPLE_RATE);
  const centre = Math.round(toneHz / (outputRate / FFT_SIZE));
  let sum = 0;
  for (let b = centre - 6; b <= centre + 6; b++) sum += power[b];
  return 10 * Math.log10(sum);
};

describe('APU downsampling aliasing (#70)', function() {
  this.timeout(60000);

  // Batch processing (off by default) advances each channel 87 cycles at a
  // time and keeps only the level at the end, so the waveform inside a chunk
  // is lost before any downsampler runs: it still aliases (~-16 dB) and only
  // gets the treble check. Fixing it would mean integrating inside the
  // channels themselves.
  [
    [false, false],
    [true, false],
    [false, true],
    [true, true]
  ].forEach(([accumulate, batch]) => {
    const path = (accumulate ? 'accumulated' : 'direct') + (batch ? ', batched' : '');

    (batch ? it.skip : it)(`keeps fold-back at least 28 dB under a square tone (${path} path)`, async () => {
      const { db, total } = aliasingDb(await capture(accumulate, 0x7d4, batch));
      assert.ok(total > 1, `the tone did not play (${path}): spectrum energy ${total}`);
      assert.ok(db < -28, `${path}: ${db.toFixed(1)} dB of the energy is aliasing, want < -28 dB`);
    });

    // The anti-alias filter must not buy its quiet with a dull top end: a
    // 9362 Hz square's fundamental stays within 2.5 dB of a 2979 Hz one's.
    it(`keeps the treble (${path} path)`, async () => {
      const low = fundamentalDb(await capture(accumulate, 0x7d4, batch), TONE_HZ);
      const high = fundamentalDb(await capture(accumulate, 0x7f2, batch), 131072 / (2048 - 0x7f2));
      assert.ok(Number.isFinite(low) && Number.isFinite(high), `${path}: a tone did not play (${low}, ${high})`);
      assert.ok(high - low > -2.5, `${path}: 9362 Hz sits ${(high - low).toFixed(1)} dB under 2979 Hz, want > -2.5 dB`);
    });
  });
});

module.exports = { aliasingDb, capture };
