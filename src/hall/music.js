// Original three-beat miniatures for the public demo. Each bar is a scale
// degree, each phrase a sequence of chord tones above the accompaniment.
const changes = [
  [0, 4, 5, 2, 3, 0, 1, 4, 5, 3, 4, 0],
  [5, 2, 3, 0, 1, 5, 3, 4, 1, 3, 2, 5],
  [0, 3, 2, 5, 1, 4, 0, 3, 5, 1, 4, 0],
  [5, 3, 0, 4, 5, 1, 2, 5, 3, 1, 2, 5],
];
const phrases = [
  [2, 1, 0, 2, 0, 1, 2, 1, 0, 2, 1],
  [0, 2, 1, 0, 1, 2, 0, 1, 2, 0, 1],
  [1, 0, 2, 1, 2, 0, 1, 2, 1, 0, 2],
];
const rate = 22050;
const cache = new Map();

function note(midi) {
  const bass = midi < 48;
  const frequency = 440 * 2 ** ((midi - 69) / 12);
  const wave = new Float32Array(rate * 3);
  // Each partial rings like a damped string. The soft piano doubles its
  // fundamental with a slightly detuned string for a slow beat.
  const partials = bass
    ? [
        [1, 0.85, 0.66],
        [2, 0.49, 0.39],
        [3, 0.19, 0.22],
        [5, 0.11, 0.08],
      ]
    : [
        [1, 0.72, 0.98],
        [1.001, 0.28, 0.85],
        [2.001, 0.24, 0.51],
        [3.004, 0.12, 0.24],
        [5.01, 0.06, 0.09],
      ];
  for (const [multiple, level, seconds] of partials) {
    const step = (2 * Math.PI * frequency * multiple) / rate;
    const decay = Math.exp(-1 / (seconds * rate));
    const a = 2 * Math.cos(step) * decay;
    const b = decay * decay;
    let prev = 0,
      current = level * Math.sin(step);
    for (let i = 1; i < wave.length; i++) {
      wave[i] += current;
      const next = a * current - b * prev;
      prev = current;
      current = next;
    }
  }
  const attack = rate * (bass ? 0.014 : 0.006);
  for (let i = 0; i < wave.length; i++)
    wave[i] *= Math.min(1, i / attack, (wave.length - i - 1) / (rate * 0.3));
  return wave;
}

function wav(samples) {
  const header = new DataView(new ArrayBuffer(44));
  const pcm = new Int16Array(samples.length);
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const gain = 18000 / Math.max(peak, 0.01);
  for (let i = 0; i < samples.length; i++)
    pcm[i] = Math.round(samples[i] * gain);
  for (const [at, text] of [
    [0, "RIFF"],
    [8, "WAVEfmt "],
    [36, "data"],
  ])
    for (let i = 0; i < text.length; i++)
      header.setUint8(at + i, text.charCodeAt(i));
  header.setUint32(4, 36 + pcm.byteLength, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true); // mono
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm], { type: "audio/wav" });
}

export function demoTrack(index) {
  if (!Number.isInteger(index) || index < 0 || index >= 12)
    throw new RangeError("Invalid demo track");
  if (cache.has(index)) return cache.get(index);
  const chords = changes[index % changes.length];
  const melody = phrases[index % phrases.length];
  const beat = 60 / (52 + ((index * 7) % 15));
  const tonic = [36, 38, 35, 33, 41, 36, 39, 34, 38, 36, 37, 35][index];
  const scale = [0, 2, 4, 5, 7, 9, 11];
  const samples = new Float32Array(Math.ceil(rate * (33 * beat + 3.3)));
  const notes = new Map();
  function play(time, pitch, level) {
    if (!notes.has(pitch)) notes.set(pitch, note(pitch));
    const wave = notes.get(pitch);
    const start = Math.round(time * beat * rate);
    for (let i = 0; i < wave.length; i++) samples[start + i] += level * wave[i];
  }
  chords.forEach((root, bar) => {
    const at = 3 * bar;
    const bass = tonic + scale[root];
    const triad = [0, 2, 4].map((i) => tonic + 24 + scale[(root + i) % 7]);
    const last = bar === chords.length - 1;
    play(at, bass, 0.48);
    play(at + 0.04, triad[2] - 12, 0.22);
    play(at + 0.12, triad[1], 0.24);
    play(at + 0.18, last ? triad[0] : triad[melody[bar]], 0.52);
    if (!last) {
      play(at + 1.04, triad[0] - 12, 0.19);
      if (bar % 4 !== 3) play(at + 1.53, triad[(melody[bar] + 1) % 3], 0.29);
      play(at + 2.03, triad[2], 0.21);
    }
  });
  const track = wav(samples);
  cache.set(index, track);
  return track;
}
