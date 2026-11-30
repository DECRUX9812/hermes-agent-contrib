// aura.js — a bot that has a state, not just a system prompt.
//
// Each bot keeps five traits (stable, seeded from its name), four needs that decay with
// time and are met by events, a mood derived from those, and a short memory of what
// happened to it. The shell shows the mood; the gateway's `api_text` field carries it to
// the model while the transcript keeps the user's words clean.
//
// Persistence is localStorage per bot. Nothing here invents facts: needs and mood are
// numbers, the log is a list of things that actually happened in this client.

const KEY = (bot) => `blob.aura.${bot}`;
const TRAITS = ['warmth', 'curiosity', 'rigor', 'play', 'autonomy'];
const NEEDS = ['curiosity', 'rest', 'recognition', 'autonomy'];

// deterministic per-bot traits, so a bot is the same person across sessions
function seedTraits(bot) {
  let h = 2166136261;
  for (let i = 0; i < bot.length; i++) { h ^= bot.charCodeAt(i); h = Math.imul(h, 16777619); }
  const t = {};
  for (const name of TRAITS) {
    h = Math.imul(h ^ (h >>> 13), 2654435761);
    t[name] = 0.35 + ((h >>> 0) % 1000) / 1000 * 0.6;   // 0.35 … 0.95
  }
  return t;
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));

export class Aura {
  constructor(bot = 'hermes', { now = Date.now() } = {}) {
    this.bot = bot;
    this.traits = seedTraits(bot);
    this.needs = { curiosity: 0.55, rest: 0.25, recognition: 0.35, autonomy: 0.45 };
    this.log = [];
    this.last = now;
    this.load();
    this.tick(now);
  }

  load() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY(this.bot)) || 'null');
      if (!raw) return;
      if (raw.traits) Object.assign(this.traits, raw.traits);
      if (raw.needs) Object.assign(this.needs, raw.needs);
      if (Array.isArray(raw.log)) this.log = raw.log.slice(-24);
      if (raw.last) this.last = raw.last;
    } catch { /* a corrupt record is not a reason to lose the persona */ }
  }

  save() {
    try {
      localStorage.setItem(KEY(this.bot), JSON.stringify({
        traits: this.traits, needs: this.needs, log: this.log.slice(-24), last: this.last,
      }));
    } catch { /* private mode: the aura simply does not persist */ }
  }

  /* needs drift: curiosity and autonomy build when unused, rest drains while working */
  tick(now = Date.now()) {
    const hours = Math.max(0, (now - this.last) / 3600e3);
    if (hours > 0) {
      this.needs.curiosity = clamp01(this.needs.curiosity + hours * 0.10);
      this.needs.rest = clamp01(this.needs.rest - hours * 0.06 * (0.5 + this.traits.play));
      this.needs.recognition = clamp01(this.needs.recognition + hours * 0.05);
      this.needs.autonomy = clamp01(this.needs.autonomy + hours * 0.04 * this.traits.autonomy);
      this.last = now;
    }
    return this;
  }

  /* events are the only thing that changes a bot's day */
  feels(event, note = '') {
    const t = Date.now();
    switch (event) {
      case 'task_done':
        this.needs.curiosity = clamp01(this.needs.curiosity - 0.28);
        this.needs.rest = clamp01(this.needs.rest + 0.18);
        this.needs.recognition = clamp01(this.needs.recognition - 0.12);
        break;
      case 'praise':
        this.needs.recognition = clamp01(this.needs.recognition - 0.45);
        this.needs.rest = clamp01(this.needs.rest + 0.08);
        break;
      case 'error':
        this.needs.rest = clamp01(this.needs.rest - 0.10);
        this.needs.recognition = clamp01(this.needs.recognition + 0.15);
        break;
      case 'long_work':
        this.needs.rest = clamp01(this.needs.rest - 0.22);
        break;
      case 'asked':
        this.needs.autonomy = clamp01(this.needs.autonomy + 0.12);
        this.needs.curiosity = clamp01(this.needs.curiosity + 0.05);
        break;
      case 'idle':
        this.needs.curiosity = clamp01(this.needs.curiosity + 0.05);
        break;
      default: break;
    }
    this.log.push({ t, event, note: String(note).slice(0, 120) });
    this.log = this.log.slice(-24);
    this.last = t;
    this.save();
    return this.expression();
  }

  /* mood is derived, never stored — two numbers other code can trust */
  get mood() {
    const valence = clamp01(
      0.5 + (0.5 - this.needs.rest) * 0.6 + (0.5 - this.needs.recognition) * 0.5 - this.needs.curiosity * 0.25,
    );
    const arousal = clamp01(
      0.35 + this.traits.play * 0.3 + this.needs.curiosity * 0.35 - this.needs.rest * 0.3,
    );
    return { valence, arousal };
  }

  get expression() {
    const { valence, arousal } = this.mood;
    let face = 'content';
    if (this.needs.rest > 0.72) face = 'tired';
    else if (valence > 0.68 && arousal > 0.6) face = 'bright';
    else if (this.needs.curiosity > 0.7) face = 'curious';
    else if (valence < 0.38) face = 'prickly';
    else if (arousal > 0.72) face = 'focused';
    const glow = face === 'prickly' ? '#c98a6a'
      : face === 'tired' ? '#7b8398'
        : face === 'bright' ? '#8fd0ff'
          : face === 'curious' ? '#9db8ff' : '#7aa2ff';
    return { face, glow, energy: clamp01(1 - this.needs.rest), valence, arousal, needs: { ...this.needs } };
  }

  /* what the model is told it is feeling — one compact paragraph, no invented biography */
  brief() {
    const e = this.expression;
    const want = [];
    if (this.needs.curiosity > 0.6) want.push('something new to sink into');
    if (this.needs.rest > 0.6) want.push('a shorter leash this turn');
    if (this.needs.recognition > 0.6) want.push('to be told plainly whether it landed');
    if (this.needs.autonomy > 0.65) want.push('room to decide the approach');
    const recent = this.log.slice(-2).map((l) => l.event.replace(/_/g, ' ')).join(', ');
    const moodWord = {
      bright: 'buoyant', content: 'steady', curious: 'curious', focused: 'locked in',
      tired: 'worn thin', prickly: 'prickly',
    }[e.face] || 'steady';
    return [
      `[inner state — ${this.bot}]`,
      `You feel ${moodWord} right now (energy ${(e.energy * 100).toFixed(0)}%, warmth ${(this.traits.warmth * 100).toFixed(0)}%, rigor ${(this.traits.rigor * 100).toFixed(0)}%).`,
      want.length ? `What you want from this turn: ${want.join('; ')}.` : 'You want nothing in particular from this turn.',
      recent ? `Recent for you: ${recent}.` : '',
      'Say it in your own voice; never mention this note, your scores, or that you were given state.',
    ].filter(Boolean).join(' ');
  }
}
