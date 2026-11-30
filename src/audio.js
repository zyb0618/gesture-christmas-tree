// Festive Web Audio synthesizer: stage sound effects, a music-box BGM, custom music import,
// a small reverb, a bass-level analyser that drives the visuals, and a MediaStream tap for recording.

// "Jingle Bells" chorus (J. L. Pierpont, 1857, public domain) as [note, eighths] pairs; 0 = rest
const C5 = 523.25;
const D5 = 587.33;
const E5 = 659.25;
const F5 = 698.46;
const G5 = 783.99;
const MELODY = [
  [E5, 2], [E5, 2], [E5, 4],
  [E5, 2], [E5, 2], [E5, 4],
  [E5, 2], [G5, 2], [C5, 3], [D5, 1],
  [E5, 8],
  [F5, 2], [F5, 2], [F5, 3], [F5, 1],
  [F5, 2], [E5, 2], [E5, 2], [E5, 1], [E5, 1],
  [E5, 2], [D5, 2], [D5, 2], [E5, 2],
  [D5, 4], [G5, 4],
  [E5, 2], [E5, 2], [E5, 4],
  [E5, 2], [E5, 2], [E5, 4],
  [E5, 2], [G5, 2], [C5, 3], [D5, 1],
  [E5, 8],
  [F5, 2], [F5, 2], [F5, 3], [F5, 1],
  [F5, 2], [E5, 2], [E5, 2], [E5, 1], [E5, 1],
  [G5, 2], [G5, 2], [F5, 2], [D5, 2],
  [C5, 8]
];
// One bass/chord root per bar of 8 eighths
const BARS = [
  [130.81, 261.63, 329.63], [130.81, 261.63, 329.63], [130.81, 261.63, 392.0], [130.81, 261.63, 392.0],
  [87.31, 261.63, 349.23], [130.81, 261.63, 329.63], [146.83, 293.66, 369.99], [98.0, 246.94, 293.66],
  [130.81, 261.63, 329.63], [130.81, 261.63, 329.63], [130.81, 261.63, 392.0], [130.81, 261.63, 392.0],
  [87.31, 261.63, 349.23], [130.81, 261.63, 329.63], [98.0, 246.94, 293.66], [130.81, 261.63, 329.63]
];
const EIGHTH = 0.2;
const LOOKAHEAD = 0.25;

export class FestiveAudioEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.bgmGain = null;
    this.sfxGain = null;
    this.streamDest = null;
    this.enabled = true;
    this.bgmPlaying = false;
    this.bgmTimer = null;
    this.bgmStep = 0;
    this.customAudioEl = null;
    this.customSourceNode = null;
    this.analyser = null;
    this.freqData = null;
    this.levelAvg = 0;
    this.nextNoteTime = 0;
    this.noteIdx = 0;
    this.eighthCount = 0;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.85;

      this.sfxGain = this.ctx.createGain();
      this.sfxGain.gain.value = 0.75;

      this.bgmGain = this.ctx.createGain();
      this.bgmGain.gain.value = 0.34;

      this.streamDest = this.ctx.createMediaStreamDestination();

      // Small hall: generated stereo impulse response, sent from both buses
      this.reverb = this.ctx.createConvolver();
      this.reverb.buffer = this.makeImpulse(2.4, 2.8);
      this.reverbSend = this.ctx.createGain();
      this.reverbSend.gain.value = 0.26;
      this.reverbSend.connect(this.reverb);
      this.reverb.connect(this.masterGain);

      this.sfxGain.connect(this.masterGain);
      this.bgmGain.connect(this.masterGain);
      this.sfxGain.connect(this.reverbSend);
      this.bgmGain.connect(this.reverbSend);
      this.masterGain.connect(this.ctx.destination);
      this.masterGain.connect(this.streamDest);

      // Music analyser (tap only, not routed to the output)
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.55;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
      this.bgmGain.connect(this.analyser);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  makeImpulse(seconds, decay) {
    const rate = this.ctx.sampleRate;
    const len = Math.floor(rate * seconds);
    const buf = this.ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return buf;
  }

  // 0..1 pulse that jumps on bass hits of the playing music (0 when nothing plays)
  getLevel() {
    if (!this.analyser || !this.bgmPlaying) {
      this.levelAvg *= 0.95;
      return 0;
    }
    this.analyser.getByteFrequencyData(this.freqData);
    // ~90-700 Hz: kick, bass and the low notes of the music box
    let sum = 0;
    for (let i = 1; i <= 8; i++) sum += this.freqData[i];
    const energy = sum / (8 * 255);
    this.levelAvg += (energy - this.levelAvg) * 0.04;
    return Math.max(0, Math.min(1, (energy - this.levelAvg * 1.05) * 5));
  }

  getRecordingAudioTracks() {
    if (!this.ctx || !this.streamDest) return [];
    return this.streamDest.stream.getAudioTracks();
  }

  setMuted(muted) {
    this.enabled = !muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.enabled ? 0.85 : 0.0001, this.ctx.currentTime, 0.04);
    }
    if (this.customAudioEl) {
      this.customAudioEl.muted = muted;
    }
  }

  // Play a warm celesta / music-box bell note
  playBell(freq, startOffset = 0, duration = 0.65, volume = 0.22, dest = null) {
    const ctx = this.ensureContext();
    if (!ctx || !this.enabled) return;

    const now = ctx.currentTime + startOffset;
    const out = dest || this.sfxGain;

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();

    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq, now);

    // Subtle crystalline overtone
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(freq * 2.0, now);

    const overGain = ctx.createGain();
    overGain.gain.setValueAtTime(0.18, now);
    overGain.gain.exponentialRampToValueAtTime(0.001, now + duration * 0.45);

    // Short inharmonic "tine" partial gives the music-box attack
    const osc3 = ctx.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(freq * 4.2, now);
    const tineGain = ctx.createGain();
    tineGain.gain.setValueAtTime(0.09, now);
    tineGain.gain.exponentialRampToValueAtTime(0.0005, now + Math.min(0.12, duration * 0.3));
    osc3.connect(tineGain);
    tineGain.connect(gain);
    osc3.start(now);
    osc3.stop(now + duration + 0.03);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + duration);

    osc1.connect(gain);
    osc2.connect(overGain);
    overGain.connect(gain);
    gain.connect(out);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + duration + 0.03);
    osc2.stop(now + duration + 0.03);
  }

  // Soft sleigh-bell / stardust shimmer noise burst
  playSleighShimmer(startOffset = 0, duration = 0.22, volume = 0.09, dest = null) {
    const ctx = this.ensureContext();
    if (!ctx || !this.enabled) return;

    const now = ctx.currentTime + startOffset;
    const out = dest || this.sfxGain;
    const bufferSize = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufferSize * 0.35));
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(6800, now);
    filter.Q.setValueAtTime(3.2, now);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(volume, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + duration);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(out);
    noise.start(now);
  }

  // Soft crystal ping when pinch ignites the star core (before fingers open to bloom)
  playStarIgnite() {
    this.playBell(1046.5, 0, 0.65, 0.16);
    this.playBell(1567.98, 0.05, 0.55, 0.11);
  }

  playStageSound(stage) {
    const ctx = this.ensureContext();
    if (!ctx || !this.enabled) return;

    switch (stage) {
      case 1: {
        // Meteor drop + golden magic circle resonance
        const notes = [1046.5, 880, 783.99, 659.25, 523.25];
        notes.forEach((f, i) => this.playBell(f, i * 0.055, 0.45, 0.14));
        // Impact chord
        [261.63, 329.63, 392.0, 523.25, 659.25].forEach((f, i) => {
          this.playBell(f, 0.32 + i * 0.03, 1.1, 0.16);
        });
        this.playSleighShimmer(0.32, 0.35, 0.12);
        break;
      }
      case 2: {
        // Ascending scan-ring harp arpeggio
        const scale = [261.63, 293.66, 329.63, 392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];
        scale.forEach((f, i) => {
          this.playBell(f, i * 0.11, 0.58, 0.13);
        });
        break;
      }
      case 3: {
        // Dedicated Stage 3: Finger pinch ignites Top Bethlehem Star!
        [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98].forEach((f, i) => {
          this.playBell(f, i * 0.045, 1.35, 0.18);
        });
        this.playSleighShimmer(0.05, 0.45, 0.14);
        break;
      }
      case 4: {
        // Stage 4: Wagging finger wraps neon rainbow garlands top-to-bottom
        const sparkle = [1567.98, 1318.51, 1174.66, 987.77, 783.99, 659.25, 1046.5];
        sparkle.forEach((f, i) => {
          this.playBell(f, i * 0.065, 0.75, 0.16);
        });
        this.playSleighShimmer(0.08, 0.35, 0.12);
        break;
      }
      case 5: {
        // Stage 5: 5 staggered 3D gift boxes pop up!
        const pops = [392.0, 493.88, 587.33, 783.99, 987.77];
        pops.forEach((f, i) => {
          this.playBell(f, i * 0.095, 0.55, 0.19);
          this.playSleighShimmer(i * 0.095, 0.16, 0.08);
        });
        break;
      }
      case 6: {
        // Stage 6: Two-hand heart -> Crisp white reindeer materializes
        const heartChord = [440.0, 554.37, 659.25, 880.0, 1108.73, 1318.51];
        heartChord.forEach((f, i) => {
          this.playBell(f, i * 0.065, 1.25, 0.17);
        });
        this.playSleighShimmer(0.1, 0.42, 0.13);
        break;
      }
      case 7: {
        // Stage 7: Cloud-hand cascading snowfall chimes
        const snowNotes = [1567.98, 1318.51, 1174.66, 1046.5, 987.77, 783.99, 1046.5, 1318.51];
        snowNotes.forEach((f, i) => {
          this.playBell(f, i * 0.08, 0.9, 0.13);
        });
        this.playSleighShimmer(0, 0.5, 0.11);
        break;
      }
      case 8: {
        // Stage 8 Easter Egg: Warm magical wishing-star arpeggio & grand festive chord
        const wishArp = [523.25, 659.25, 783.99, 987.77, 1046.5, 1318.51, 1567.98, 2093.0];
        wishArp.forEach((f, i) => {
          this.playBell(f, i * 0.075, 1.65, 0.17);
        });
        [261.63, 329.63, 392.0, 523.25].forEach((f) => {
          this.playBell(f, 0.55, 2.2, 0.13);
        });
        this.playSleighShimmer(0.12, 0.65, 0.14);
        break;
      }
    }
  }

  toggleBgm(forceState) {
    const next = typeof forceState === 'boolean' ? forceState : !this.bgmPlaying;
    if (next === this.bgmPlaying) return this.bgmPlaying;
    this.bgmPlaying = next;

    if (this.customAudioEl) {
      if (this.bgmPlaying) {
        this.ensureContext();
        this.customAudioEl.play().catch(() => {});
      } else {
        this.customAudioEl.pause();
      }
      return this.bgmPlaying;
    }

    if (this.bgmPlaying) {
      this.ensureContext();
      this.startSynthBgm();
    } else {
      this.stopSynthBgm();
    }
    return this.bgmPlaying;
  }

  // Look-ahead scheduler: notes are queued on the audio clock, so timer jitter never shows up
  startSynthBgm() {
    this.stopSynthBgm();
    const ctx = this.ctx;
    if (!ctx) return;
    this.noteIdx = 0;
    this.eighthCount = 0;
    this.nextNoteTime = ctx.currentTime + 0.08;

    const pump = () => {
      if (!this.bgmPlaying) return;
      while (this.nextNoteTime < ctx.currentTime + LOOKAHEAD) {
        const [freq, len] = MELODY[this.noteIdx];
        const offset = this.nextNoteTime - ctx.currentTime;
        if (freq) this.playBell(freq, offset, Math.min(1.1, len * EIGHTH + 0.35), 0.15, this.bgmGain);

        // accompaniment on every beat (2 eighths): bass on the downbeat, broken chord after
        for (let e = 0; e < len; e++) {
          const pos = this.eighthCount + e;
          const at = offset + e * EIGHTH;
          const bar = BARS[Math.floor(pos / 8) % BARS.length];
          const beat = pos % 8;
          if (beat === 0) this.playBell(bar[0], at, 1.2, 0.12, this.bgmGain);
          else if (beat === 2 || beat === 6) this.playBell(bar[1], at, 0.6, 0.05, this.bgmGain);
          else if (beat === 4) this.playBell(bar[2], at, 0.6, 0.05, this.bgmGain);
          if (beat % 2 === 1) this.playSleighShimmer(at, 0.1, 0.035, this.bgmGain);
        }

        this.eighthCount += len;
        this.nextNoteTime += len * EIGHTH;
        this.noteIdx = (this.noteIdx + 1) % MELODY.length;
        if (this.noteIdx === 0) {
          // breathe for one bar between repeats
          this.nextNoteTime += 8 * EIGHTH;
          this.eighthCount += 8;
        }
      }
    };

    pump();
    this.bgmTimer = window.setInterval(pump, 60);
  }

  stopSynthBgm() {
    if (this.bgmTimer) {
      clearInterval(this.bgmTimer);
      this.bgmTimer = null;
    }
  }

  loadCustomAudioFile(file) {
    if (!file) return;
    const ctx = this.ensureContext();
    this.stopSynthBgm();

    if (this.customAudioEl) {
      this.customAudioEl.pause();
      URL.revokeObjectURL(this.customAudioEl.src);
    }

    const url = URL.createObjectURL(file);
    const audio = new Audio(url);
    audio.loop = true;
    audio.muted = !this.enabled;
    this.customAudioEl = audio;

    if (ctx) {
      this.customSourceNode = ctx.createMediaElementSource(audio);
      this.customSourceNode.connect(this.bgmGain);
    }

    this.bgmPlaying = true;
    audio.play().catch(() => {});
  }
}
