import { clamp } from "./score-utils.js";

const VOICE_FORMANTS = {
  C: [500, 900, 2600],
  D: [420, 1900, 2600],
  E: [300, 2300, 3000],
  F: [800, 1200, 2600],
  G: [500, 900, 2600],
  A: [800, 1200, 2600],
  B: [300, 2300, 3000]
};

const INSTRUMENT_PROFILES = {
  piano: {
    harmonics: [0, 1, 0.55, 0.32, 0.2, 0.13, 0.08, 0.05, 0.035, 0.022, 0.015, 0.01],
    attack: 0.006,
    sustain: 0.26,
    release: 0.14,
    cutoffFactor: 5.5,
  },
  electric: {
    harmonics: [0, 1, 0.18, 0.08, 0.03, 0.015],
    attack: 0.012,
    sustain: 0.55,
    release: 0.18,
    cutoffFactor: 4.2,
  },
  soft: {
    harmonics: [0, 1, 0.12, 0.04, 0.015],
    attack: 0.045,
    sustain: 0.5,
    release: 0.35,
    cutoffFactor: 2.8,
  },
};

export class AudioEngineError extends Error {}

export class PlayerEngine {
  constructor() {
    this.score = null;
    this.events = [];
    this.beats = [];
    this.rate = 1;
    this.volume = 75;
    this.instrument = "piano";
    this.metronome = false;
    this.countInEnabled = true;
    this.position = 0;
    this.playing = false;
    this.ctx = null;
    this._startedAt = 0;
    this._anchorBase = 0;
    this._timer = null;
    this._scheduledIndex = 0;
    this._beatIndex = 0;
    this._active = [];
    this._previewActive = [];
    this._loopRange = null;
    this._lastMeasureIndex = 0;
    this._lookahead = 0.7;
    this._mutedParts = new Set();
    this._partGains = new Map();
    this._waveCache = new Map();
    this._countIn = null;
    this.onStateChange = null;
    this.onCountIn = null;
    this.onEnd = null;
    this.onLoop = null;
    this._volume = 0.75;
    this.guideParts = new Set();
    this._guideSet = "high";
    this._voiceCount = 0;
    this._voiceCalls = 0;
    this._voiceBuffers = new Map();
    this._voiceLoadPromise = null;
  }

  setGuideParts(keys) {
    this.guideParts = new Set(keys || []);
    if (this.guideParts.size) {
      const mids = [];
      for (const ev of this.events) {
        if (this.guideParts.has(ev.part)) {
          for (const n of ev.notes) mids.push(n.midi);
        }
      }
      mids.sort((a, b) => a - b);
      const median = mids.length ? mids[Math.floor(mids.length / 2)] : 64;
      // 双手时也只用一套录音，保证两只手是同一个人的音色。
      this._guideSet = median >= 60 ? "high" : "low";
      this.ensureContext()
        .then(() => this._loadVoiceBuffers())
        .catch(() => {});
    }
  }

  async _loadVoiceBuffers() {
    if (!this.ctx) return;
    if (this._voiceLoadPromise) return this._voiceLoadPromise;
    const files = { C: "do", D: "re", E: "mi", F: "fa", G: "sol", A: "la", B: "si" };
    this._voiceLoadPromise = (async () => {
      const tasks = [];
      for (const set of ["low", "high"]) {
        for (const [step, file] of Object.entries(files)) {
          tasks.push((async () => {
            const key = `${set}:${step}`;
            if (this._voiceBuffers.has(key)) return;
            try {
              const res = await fetch(new URL(`./voices/${set}/${file}.wav`, import.meta.url));
              if (!res.ok) return;
              const data = await res.arrayBuffer();
              const buffer = await this.ctx.decodeAudioData(data);
              this._voiceBuffers.set(key, buffer);
            } catch (err) {}
          })());
        }
      }
      await Promise.all(tasks);
      if (this._voiceBuffers.size < 7) this._voiceLoadPromise = null;
    })();
    return this._voiceLoadPromise;
  }

  get duration() {
    return this.score ? this.score.duration_seconds : 0;
  }

  get secondsPerQuarter() {
    return this.score ? 60 / this.score.tempo_bpm : 0.6;
  }

  get isPlaying() {
    return this.playing;
  }

  get isCountingIn() {
    return Boolean(this._countIn && this.ctx && this.ctx.currentTime < this._anchorCtx);
  }

  async ensureContext() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) {
        throw new AudioEngineError("这个浏览器不支持网页音频播放。请换用最新版 Edge、Chrome、Firefox 或 Safari。");
      }
      this.ctx = new Ctx({ latencyHint: "interactive" });
      this._buildGraph();
      this._applyVolume();
      this._buildPartGains();
      this._loadVoiceBuffers().catch(() => {});
    }
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    return this.ctx;
  }

  _buildGraph() {
    const ctx = this.ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0.0001;
    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -20;
    this.compressor.knee.value = 24;
    this.compressor.ratio.value = 3.5;
    this.compressor.attack.value = 0.006;
    this.compressor.release.value = 0.25;
    this.master.connect(this.compressor);
    this.compressor.connect(ctx.destination);

    this.reverb = ctx.createConvolver();
    this.reverb.buffer = this._makeImpulse(1.9, 2.6);
    this.reverbWet = ctx.createGain();
    this.reverbWet.gain.value = 0.16;
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 1;
    this.reverbSend.connect(this.reverb);
    this.reverb.connect(this.reverbWet);
    this.reverbWet.connect(this.master);
  }

  _makeImpulse(seconds, decay) {
    const ctx = this.ctx;
    const rate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(rate * seconds));
    const impulse = ctx.createBuffer(2, length, rate);
    for (let channel = 0; channel < 2; channel += 1) {
      const data = impulse.getChannelData(channel);
      for (let i = 0; i < length; i += 1) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    return impulse;
  }

  _applyVolume() {
    if (!this.master || !this.ctx) return;
    const now = this.ctx.currentTime;
    this._volume = clamp(Number(this.volume) / 100, 0, 1);
    const target = Math.max(0.0001, this._volume * 0.9);
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(target, now, 0.03);
  }

  setVolume(percent) {
    this.volume = clamp(Number(percent) || 0, 0, 100);
    this._applyVolume();
  }

  setInstrument(instrument) {
    if (INSTRUMENT_PROFILES[instrument]) {
      this.instrument = instrument;
    }
  }

  _buildPartGains() {
    if (!this.ctx || !this.score) return;
    for (const [key, node] of this._partGains.entries()) {
      try {
        node.disconnect();
      } catch {
        /* noop */
      }
      this._partGains.delete(key);
    }
    for (const part of this.score.parts || []) {
      const gain = this.ctx.createGain();
      gain.gain.value = this._mutedParts.has(part.key) ? 0 : 1;
      gain.connect(this.master);
      gain.connect(this.reverbSend);
      this._partGains.set(part.key, gain);
    }
  }

  setScore(score) {
    this.stop({ silent: true });
    this.score = score;
    const spq = this.secondsPerQuarter;
    this.events = [];
    for (const measure of score.measures || []) {
      for (const event of measure.events) {
        const startSec = event.start * spq;
        const durationSec = event.duration * spq;
        this.events.push({
          ...event,
          startSec,
          endSec: startSec + durationSec,
          durationSec,
          measureIndex: measure.index,
          measureStart: measure.start * spq,
          measureDuration: measure.duration * spq,
        });
      }
    }
    this.events.sort((a, b) => a.startSec - b.startSec || (a.rest === b.rest ? 0 : a.rest ? 1 : -1));
    this.beats = [];
    const beatUnit = score.time_signature?.beat_unit || 1;
    for (const measure of score.measures || []) {
      const beatCount = Math.max(1, Math.round(measure.duration / beatUnit));
      for (let index = 0; index < beatCount; index += 1) {
        this.beats.push({
          sec: (measure.start + index * beatUnit) * spq,
          accent: index === 0,
          measureIndex: measure.index,
        });
      }
    }
    this.position = 0;
    this._lastMeasureIndex = 0;
    this._loopRange = null;
    this.playing = false;
    this._countIn = null;
    if (this.ctx) {
      this._buildPartGains();
    } else {
      // Force re-creation on first playback.
      this._partGains.clear();
    }
    this._notifyState();
  }

  setMutedParts(mutedKeys) {
    this._mutedParts = new Set(mutedKeys);
    for (const [key, gain] of this._partGains.entries()) {
      if (!this.ctx) break;
      gain.gain.setTargetAtTime(this._mutedParts.has(key) ? 0 : 1, this.ctx.currentTime, 0.015);
    }
  }

  isPartMuted(key) {
    return this._mutedParts.has(key);
  }

  setRate(rate) {
    const next = clamp(Number(rate) || 1, 0.25, 1.5);
    if (Math.abs(next - this.rate) < 0.001) return;
    const wasPlaying = this.playing;
    const position = this.getPosition();
    this.rate = Math.round(next * 100) / 100;
    if (wasPlaying) {
      this._startAt(position, { countIn: false });
    } else {
      this.position = position;
      this._notifyState();
    }
  }

  setMetronome(enabled) {
    this.metronome = Boolean(enabled);
    if (this.playing) {
      this._resetBeatIndex();
    }
  }

  setCountIn(enabled) {
    this.countInEnabled = Boolean(enabled);
  }

  setLoopMeasure(index) {
    if (!this.score || index == null) {
      this._loopRange = null;
      return;
    }
    const measure = this.score.measures[index];
    if (!measure) return;
    const spq = this.secondsPerQuarter;
    this._loopRange = {
      start: measure.start * spq,
      end: (measure.start + measure.duration) * spq,
      measureIndex: index,
    };
    const position = this.getPosition();
    if (position < this._loopRange.start || position >= this._loopRange.end) {
      this.seek(this._loopRange.start, { autoPlay: this.playing });
    }
  }

  get loopMeasureIndex() {
    return this._loopRange ? this._loopRange.measureIndex : null;
  }

  async play({ countIn = false } = {}) {
    if (!this.score) return;
    await this.ensureContext();
    if (this.playing) return;
    let start = this.position;
    if (start >= this.duration - 0.04) start = 0;
    this._startAt(start, { countIn: Boolean(countIn) });
  }

  _startAt(position, { countIn = false } = {}) {
    if (!this.ctx || !this.score) return;
    this._voiceCount = 0;
    this._voiceCalls = 0;
    this._clearSchedule();
    const now = this.ctx.currentTime;
    const start = clamp(position, 0, this.duration);
    this.position = start;
    this._anchorBase = start;
    const beatLengthQuarters = this.score.time_signature?.beat_unit || 1;
    const beatSeconds = (this.secondsPerQuarter * beatLengthQuarters) / this.rate;
    const numerator = Math.max(1, Number(this.score.time_signature?.numerator) || 4);
    const countBeats = Math.min(6, Math.max(1, numerator));
    this._countIn = null;
    let anchor = now + 0.1;
    if (countIn && this.countInEnabled && start < this.duration - 0.02) {
      const countStart = now + 0.18;
      for (let index = 0; index < countBeats; index += 1) {
        this._click(countStart + index * beatSeconds, index === 0);
      }
      anchor = countStart + countBeats * beatSeconds + 0.06;
      this._countIn = { beats: countBeats, beatSeconds, startCtx: countStart, endCtx: anchor };
      if (this.onCountIn) {
        this.onCountIn({ beats: countBeats, beatSeconds });
      }
    }
    this._anchorCtx = anchor;
    this.playing = true;
    this._scheduledIndex = this._firstEventIndexAt(start);
    this._resetBeatIndex(start);
    this._schedule();
    this._startTimer();
    this._notifyState();
  }

  _firstEventIndexAt(seconds) {
    let low = 0;
    let high = this.events.length - 1;
    let result = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (this.events[mid].endSec <= seconds + 0.001) {
        low = mid + 1;
      } else {
        result = mid;
        high = mid - 1;
      }
    }
    return result;
  }

  _resetBeatIndex(seconds = this.getPosition()) {
    this._beatIndex = 0;
    while (this._beatIndex < this.beats.length && this.beats[this._beatIndex].sec < seconds - 0.001) {
      this._beatIndex += 1;
    }
  }

  _baseAt(contextTime) {
    return this._anchorBase + (contextTime - this._anchorCtx) * this.rate;
  }

  getPosition() {
    if (!this.ctx || !this.playing) return this.position;
    // During a count-in the musical position must stay parked at the point
    // where playback will begin.  Without this guard the negative offset
    // before the first beat clamps to zero, which makes the UI jump back to
    // measure one and announces the wrong measure while counting in.
    if (this.isCountingIn) return this._anchorBase;
    const base = this._baseAt(this.ctx.currentTime);
    return clamp(base, 0, this.duration);
  }

  getMeasureIndex() {
    if (!this.score?.measures?.length) return 0;
    const position = this.getPosition();
    let low = 0;
    let high = this.score.measures.length - 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const measure = this.score.measures[mid];
      const start = measure.start * this.secondsPerQuarter;
      const end = (measure.start + measure.duration) * this.secondsPerQuarter;
      if (position < start) high = mid - 1;
      else if (position >= end - 0.0001) low = mid + 1;
      else return mid;
    }
    return Math.max(0, Math.min(this.score.measures.length - 1, low));
  }

  getCountInRemaining() {
    if (!this.isCountingIn || !this._countIn) return 0;
    return Math.max(0, this._countIn.endCtx - this.ctx.currentTime);
  }

  _startTimer() {
    this._stopTimer();
    this._timer = window.setInterval(() => this._schedule(), 55);
  }

  _stopTimer() {
    if (this._timer) {
      window.clearInterval(this._timer);
      this._timer = null;
    }
  }

  _schedule() {
    if (!this.playing || !this.ctx) return;
    const now = this.ctx.currentTime;
    const baseNow = Math.max(0, this._baseAt(now));
    if (this._countIn && now < this._anchorCtx) {
      // Notes are still scheduled ahead of the anchor so the downbeat is tight.
    }
    const loop = this._loopRange;
    if (loop) {
      if (this.getPosition() >= loop.end - 0.015) {
        this._restartLoop(loop);
        return;
      }
    } else if (baseNow >= this.duration - 0.01) {
      this._finish();
      return;
    }
    const horizon = Math.min(
      this._anchorBase + (now + this._lookahead - this._anchorCtx) * this.rate,
      loop ? loop.end - 1e-4 : this.duration
    );
    const lowerBound = Math.max(baseNow, this._anchorBase) - 0.02;

    while (this._scheduledIndex < this.events.length) {
      const event = this.events[this._scheduledIndex];
      if (event.endSec <= lowerBound) {
        this._scheduledIndex += 1;
        continue;
      }
      if (event.startSec > horizon + 0.02) break;
      if (loop && event.startSec >= loop.end - 1e-4) break;
      if (!event.rest && event.notes.length) {
        let startSec = event.startSec;
        let endSec = event.endSec;
        if (loop) endSec = Math.min(endSec, loop.end);
        if (endSec > baseNow + 0.015) {
          let when = this._anchorCtx + (Math.max(startSec, this._anchorBase) - this._anchorBase) / this.rate;
          when = Math.max(when, now + 0.015);
          const realDuration = Math.max(0.05, (endSec - Math.max(startSec, baseNow)) / this.rate);
          const velocity = event.notes.length > 1 ? 0.15 : 0.22;
          this._playEvent(event, when, realDuration, velocity);
        }
      }
      this._scheduledIndex += 1;
    }

    if (this.metronome) {
      while (this._beatIndex < this.beats.length) {
        const beat = this.beats[this._beatIndex];
        if (loop && beat.sec >= loop.end - 1e-4) break;
        if (beat.sec > horizon + 0.02) break;
        if (beat.sec >= lowerBound) {
          let when = this._anchorCtx + (beat.sec - this._anchorBase) / this.rate;
          when = Math.max(when, now + 0.01);
          this._click(when, beat.accent);
        }
        this._beatIndex += 1;
      }
    }
  }

  _restartLoop(loop) {
    const wasPlaying = this.playing;
    if (this.onLoop) this.onLoop(loop.measureIndex);
    this._clearSchedule();
    this._scheduledIndex = this._firstEventIndexAt(loop.start);
    this._resetBeatIndex(loop.start);
    this._anchorBase = loop.start;
    this._anchorCtx = this.ctx.currentTime + 0.02;
    this.playing = wasPlaying;
    this.position = loop.start;
    this._countIn = null;
    this._schedule();
    this._notifyState();
  }

  pause() {
    if (!this.playing) return;
    const position = this.getPosition();
    this.playing = false;
    this.position = position;
    this._countIn = null;
    this._clearSchedule();
    this._stopTimer();
    this._notifyState();
  }

  stop({ silent = false } = {}) {
    this.playing = false;
    this.position = 0;
    this._countIn = null;
    this._clearSchedule();
    this._stopTimer();
    if (!silent) this._notifyState();
  }

  seek(seconds, { autoPlay = false } = {}) {
    if (!this.score) return;
    const position = clamp(Number(seconds) || 0, 0, this.duration);
    const wasPlaying = this.playing;
    this.position = position;
    if (wasPlaying || autoPlay) {
      this._startAt(position, { countIn: false });
    } else {
      this._notifyState();
    }
  }

  seekToMeasure(index, { autoPlay = true } = {}) {
    if (!this.score?.measures?.length) return;
    const measure = this.score.measures[clamp(index, 0, this.score.measures.length - 1)];
    this.seek(measure.start * this.secondsPerQuarter, { autoPlay: autoPlay && this.playing ? true : false });
    if (autoPlay && !this.playing) {
      this.position = measure.start * this.secondsPerQuarter;
      this._notifyState();
    }
  }

  _finish() {
    this.playing = false;
    this.position = this.duration;
    this._countIn = null;
    this._clearSchedule();
    this._stopTimer();
    this._notifyState();
    if (this.onEnd) this.onEnd();
  }

  _clearSchedule() {
    if (this.ctx) {
      const now = this.ctx.currentTime;
      for (const item of this._active) {
        try {
          item.gain.gain.cancelScheduledValues(now);
          item.gain.gain.setTargetAtTime(0.0001, now, 0.012);
          item.source.stop(now + 0.05);
        } catch {
          /* noop */
        }
      }
    }
    this._active = [];
  }

  _notifyState() {
    if (this.onStateChange) {
      this.onStateChange({
        playing: this.playing,
        position: this.position,
        duration: this.duration,
        measureIndex: this.getMeasureIndex(),
        rate: this.rate,
      });
    }
  }

  _waveForInstrument() {
    if (!this.ctx) return null;
    if (this._waveCache.has(this.instrument)) return this._waveCache.get(this.instrument);
    const profile = INSTRUMENT_PROFILES[this.instrument] || INSTRUMENT_PROFILES.piano;
    const real = new Float32Array(profile.harmonics.length);
    const imag = new Float32Array(profile.harmonics.length);
    profile.harmonics.forEach((value, index) => {
      imag[index] = value;
    });
    const wave = this.ctx.createPeriodicWave(real, imag, { disableNormalization: false });
    this._waveCache.set(this.instrument, wave);
    return wave;
  }

  _partNode(partKey) {
    let node = this._partGains.get(partKey);
    if (!node && this.ctx) {
      node = this.ctx.createGain();
      node.gain.value = this._mutedParts.has(partKey) ? 0 : 1;
      node.connect(this.master);
      node.connect(this.reverbSend);
      this._partGains.set(partKey, node);
    }
    return node;
  }

  _playEvent(event, when, duration, velocity) {
    for (const note of event.notes) {
      this._tone(note.midi, when, duration, velocity, event.part);
    }
    if (this.guideParts.size && this.guideParts.has(event.part)) {
      this._voice(event.notes, when, duration);
    }
  }

  /* 唱谱：优先播放预录的中文唱名音节（真人音色），按音高选低/高两套并微调速度；
   * 如果音节还没加载好，退回合成哼唱。 */
  _voice(notes, when, duration) {
    if (!this.ctx) return;
    this._voiceCalls += 1;
    if (this._voiceBuffers.size >= 14) {
      this._voiceSample(notes, when, duration);
    } else {
      this._voiceFormant(notes, when, duration);
      this._loadVoiceBuffers().catch(() => {});
    }
  }

  _pickVoice(midi) {
    const f0 = 440 * Math.pow(2, (midi - 69) / 12);
    const set = this._guideSet || "high";
    const base = set === "low" ? 150 : 280;
    let rate = f0 / base;
    while (rate > 2.0) rate /= 2;
    while (rate < 0.7) rate *= 2;
    return { set, rate };
  }

  _voiceSample(notes, when, duration) {
    const ctx = this.ctx;
    const hold = Math.max(0.1, duration);
    const peak = this.guideParts.size > 1 ? 0.45 : notes.length > 1 ? 0.55 : 0.8;
    for (const note of notes) {
      const pick = this._pickVoice(note.midi);
      const buffer = this._voiceBuffers.get(`${pick.set}:${note.step}`);
      if (!buffer) continue;
      this._voiceCount += 1;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.setValueAtTime(pick.rate, when);

      const gain = ctx.createGain();
      const natural = buffer.duration / pick.rate;
      // 每个音只唱到音符时值的 ~82%，留出一点空隙，连续同音才不会糊成一声。
      const voiced = Math.min(natural, Math.max(0.09, hold * 0.82));
      const end = when + voiced;
      const fade = Math.min(0.03, Math.max(0.006, (end - when) / 3));
      gain.gain.setValueAtTime(0.0001, when);
      gain.gain.linearRampToValueAtTime(peak, when + Math.min(0.012, fade));
      gain.gain.setValueAtTime(peak, Math.max(when + 0.02, end - fade));
      gain.gain.linearRampToValueAtTime(0.0001, end);

      src.connect(gain);
      gain.connect(this.master);
      src.start(when);
      src.stop(end + 0.02);
    }
  }

  _voiceFormant(notes, when, duration) {
    const ctx = this.ctx;
    const hold = Math.max(0.12, duration);
    const peak = notes.length > 1 ? 0.09 : 0.16;
    for (const note of notes) {
      const f0 = 440 * Math.pow(2, (note.midi - 69) / 12);
      const formants = VOICE_FORMANTS[note.step] || VOICE_FORMANTS.C;

      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(f0, when);

      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.setValueAtTime(5.1, when);
      lfoGain.gain.setValueAtTime(8, when);
      lfo.connect(lfoGain);
      lfoGain.connect(osc.detune);

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, when);
      env.gain.linearRampToValueAtTime(peak, when + 0.04);
      env.gain.setTargetAtTime(peak * 0.8, when + 0.12, 0.3);
      env.gain.setTargetAtTime(0.0001, when + hold, 0.08);

      const gains = [1, 0.5, 0.22];
      for (let i = 0; i < formants.length; i += 1) {
        const bp = ctx.createBiquadFilter();
        bp.type = "bandpass";
        bp.frequency.setValueAtTime(formants[i], when);
        bp.Q.setValueAtTime([5, 7, 9][i], when);
        const g = ctx.createGain();
        g.gain.setValueAtTime(gains[i], when);
        osc.connect(bp);
        bp.connect(g);
        g.connect(env);
      }

      env.connect(this.master);
      osc.start(when);
      lfo.start(when);
      osc.stop(when + hold + 0.25);
      lfo.stop(when + hold + 0.25);
    }
  }

  _tone(midi, when, duration, velocity, partKey, { bypassMute = false, preview = false } = {}) {
    if (!this.ctx) return null;
    const frequency = 440 * Math.pow(2, (midi - 69) / 12);
    const profile = INSTRUMENT_PROFILES[this.instrument] || INSTRUMENT_PROFILES.piano;
    const osc = this.ctx.createOscillator();
    const wave = this._waveForInstrument();
    if (wave) osc.setPeriodicWave(wave);
    else osc.type = "triangle";
    osc.frequency.setValueAtTime(frequency, when);
    const filter = this.ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.Q.value = 0.45;
    filter.frequency.setValueAtTime(
      clamp(frequency * profile.cutoffFactor, 550, 9800),
      when
    );
    const gain = this.ctx.createGain();
    const attack = profile.attack;
    const hold = Math.max(0.04, duration);
    const peak = Math.max(0.02, velocity);
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peak, when + Math.min(attack, hold * 0.35));
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * profile.sustain), when + Math.min(hold * 0.55, 0.4));
    gain.gain.exponentialRampToValueAtTime(0.0001, when + hold + profile.release);
    osc.connect(filter);
    filter.connect(gain);
    const destination = bypassMute ? this.master : this._partNode(partKey);
    let lastNode = gain;
    try {
      const pan = this.ctx.createStereoPanner();
      pan.pan.value = clamp((midi - 60) / 160, -0.35, 0.35);
      gain.connect(pan);
      lastNode = pan;
    } catch {
      /* StereoPanner is optional. */
    }
    lastNode.connect(destination);
    osc.start(when);
    osc.stop(when + hold + profile.release + 0.05);
    const item = { source: osc, gain, preview };
    this._active.push(item);
    osc.onended = () => {
      const index = this._active.indexOf(item);
      if (index >= 0) this._active.splice(index, 1);
      try {
        gain.disconnect();
      } catch {
        /* noop */
      }
    };
    return item;
  }

  _click(when, accent = false) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(accent ? 1760 : 1174, when);
    const peak = accent ? 0.16 : 0.09;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peak, when + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.055);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(when);
    osc.stop(when + 0.07);
    const item = { source: osc, gain, preview: false };
    this._active.push(item);
    osc.onended = () => {
      const index = this._active.indexOf(item);
      if (index >= 0) this._active.splice(index, 1);
    };
  }

  async previewEvent(event, { bypassMute = true } = {}) {
    if (!event || event.rest || !event.notes?.length) return;
    await this.ensureContext();
    this.stopPreview();
    const duration = clamp(event.durationSec || 1, 0.25, 2.4);
    const when = this.ctx.currentTime + 0.04;
    for (const note of event.notes) {
      const item = this._tone(note.midi, when, duration, event.notes.length > 1 ? 0.16 : 0.24, event.part, {
        bypassMute,
        preview: true,
      });
      if (item) this._previewActive.push(item);
    }
  }

  async previewNotes(notes, durationSeconds = 1.2) {
    await this.ensureContext();
    this.stopPreview();
    const when = this.ctx.currentTime + 0.04;
    const duration = clamp(durationSeconds, 0.2, 3);
    for (const note of notes) {
      const item = this._tone(note.midi, when, duration, 0.2, null, { bypassMute: true, preview: true });
      if (item) this._previewActive.push(item);
    }
  }

  stopPreview() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    for (const item of this._previewActive) {
      try {
        item.gain.gain.cancelScheduledValues(now);
        item.gain.gain.setTargetAtTime(0.0001, now, 0.01);
        item.source.stop(now + 0.04);
      } catch {
        /* noop */
      }
    }
    this._previewActive = [];
  }

  dispose() {
    this.stop({ silent: true });
    this.stopPreview();
    if (this.ctx) {
      try {
        this.ctx.close();
      } catch {
        /* noop */
      }
      this.ctx = null;
    }
  }
}
