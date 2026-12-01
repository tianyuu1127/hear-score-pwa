import { PlayerEngine } from "./audio.js";

/* ============================================================
 * 基础工具
 * ============================================================ */
const $ = (sel) => document.querySelector(sel);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const round4 = (v) => Math.round(v * 10000) / 10000;
const naturalCompare = (a, b) => a.localeCompare(b, "zh-CN", { numeric: true, sensitivity: "base" });

const state = {
  scores: [],
  current: null,
  pitched: [],
  noteIndex: 0,
  rate: 1,
  loop: false,
  metronome: false,
  countIn: true,
  guideParts: [],
  mutedBeforeGuide: null,
  muted: new Set()
};

const engine = new PlayerEngine();
const ERRORS = [];
window.addEventListener("error", (e) => ERRORS.push(String(e.message || e.error)));

/* ============================================================
 * IndexedDB：乐谱存在本机
 * ============================================================ */
const DB_NAME = "hear-score-offline";
const DB_VERSION = 1;
const STORE = "scores";
const LS_KEY = "hear-score-offline-scores-v1";
let storageMode = "idb";

function openDB() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("IndexedDB 打开超时"));
    }, 5000);

    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      window.clearTimeout(timer);
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(req.error || new Error("IndexedDB 不可用"));
    };
  });
}

function lsAll() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function lsSave(all) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(all));
  } catch {
    throw new Error("本地存储空间已满");
  }
}

async function dbAll() {
  if (storageMode === "local") return lsAll();
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn("[pwa] IndexedDB 不可用，改用 localStorage", err);
    storageMode = "local";
    return lsAll();
  }
}

async function dbPut(score) {
  if (storageMode === "local") {
    const all = lsAll();
    const i = all.findIndex((s) => s.id === score.id);
    if (i >= 0) all[i] = score;
    else all.push(score);
    lsSave(all);
    return;
  }
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(score);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("[pwa] IndexedDB 写入失败，改用 localStorage", err);
    storageMode = "local";
    const all = lsAll();
    const i = all.findIndex((s) => s.id === score.id);
    if (i >= 0) all[i] = score;
    else all.push(score);
    lsSave(all);
  }
}

async function dbDelete(id) {
  if (storageMode === "local") {
    lsSave(lsAll().filter((s) => s.id !== id));
    return;
  }
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn("[pwa] IndexedDB 删除失败，改用 localStorage", err);
    storageMode = "local";
    lsSave(lsAll().filter((s) => s.id !== id));
  }
}

function uid() {
  return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/* ============================================================
 * MusicXML → 应用内部的乐谱结构
 * 只支持 score-partwise；够用于 Oemer / MuseScore / IMSLP 的常见导出
 * ============================================================ */
const STEP_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const ACC_TEXT = { "-2": "𝄫", "-1": "♭", "0": "", "1": "♯", "2": "𝄪" };
const TYPE_CN = {
  breve: "二全音符", whole: "全音符", half: "二分音符", quarter: "四分音符",
  eighth: "八分音符", "16th": "十六分音符", "32nd": "三十二分音符", "64th": "六十四分音符"
};
const KEY_NAMES = {
  0: "C 大调", 1: "G 大调", 2: "D 大调", 3: "A 大调", 4: "E 大调",
  5: "B 大调", 6: "升 F 大调", 7: "升 C 大调",
  "-1": "F 大调", "-2": "降 B 大调", "-3": "降 E 大调", "-4": "降 A 大调",
  "-5": "降 D 大调", "-6": "降 G 大调", "-7": "降 C 大调"
};

function child(el, name) {
  if (!el) return null;
  for (const c of el.children) if (c.localName === name) return c;
  return null;
}
function children(el, name) {
  return el ? Array.from(el.children).filter((c) => c.localName === name) : [];
}
function childText(el, name) {
  const c = child(el, name);
  return c ? c.textContent.trim() : "";
}

function durationLabel(type, dots, quarters) {
  let base = TYPE_CN[type] || "";
  if (!base) {
    if (quarters >= 4) base = "全音符";
    else if (quarters >= 2) base = "二分音符";
    else if (quarters >= 1) base = "四分音符";
    else if (quarters >= 0.5) base = "八分音符";
    else if (quarters >= 0.25) base = "十六分音符";
    else base = "短音符";
  }
  if (dots > 0) {
    if (base.endsWith("音符")) base = base.slice(0, -2) + "附点" + "音符";
  }
  return base;
}

function clefLabel(sign) {
  if (sign === "G") return "高音谱号";
  if (sign === "F") return "低音谱号";
  if (sign === "C") return "中音谱号";
  return "谱号";
}

function parseMusicXML(text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) {
    throw new Error("MusicXML 解析失败，文件可能不完整");
  }
  const root = doc.documentElement;
  if (root.localName !== "score-partwise") {
    throw new Error("目前只支持 score-partwise 格式的 MusicXML");
  }

  const work = child(root, "work");
  const title =
    (work && childText(work, "work-title")) ||
    childText(root, "movement-title") ||
    "未命名乐谱";

  let composer = "";
  const ident = child(root, "identification");
  if (ident) {
    for (const c of children(ident, "creator")) {
      if (c.getAttribute("type") === "composer") composer = c.textContent.trim();
    }
  }
  if (/transcribed by oemer/i.test(composer)) composer = "";

  const partNames = new Map();
  const partList = child(root, "part-list");
  if (partList) {
    for (const sp of children(partList, "score-part")) {
      partNames.set(sp.getAttribute("id"), childText(sp, "part-name") || "声部");
    }
  }

  const partEls = children(root, "part");
  if (!partEls.length) throw new Error("MusicXML 里没有声部");

  let time = { num: 4, den: 4 };
  let fifths = 0;
  let tempo = 0;
  let hasTie = false;

  const parsed = [];

  for (const partEl of partEls) {
    const partId = partEl.getAttribute("id") || "P1";
    const clefs = {};
    const staffSet = new Set();
    const measures = [];
    let divisions = 1;

    for (const mEl of children(partEl, "measure")) {
      let cursor = 0;
      let lastStart = 0;
      let end = 0;
      const raw = [];

      for (const el of mEl.children) {
        const name = el.localName;
        if (name === "attributes") {
          const d = childText(el, "divisions");
          if (d) divisions = parseInt(d, 10) || 1;
          const t = child(el, "time");
          if (t) {
            time = {
              num: parseInt(childText(t, "beats"), 10) || 4,
              den: parseInt(childText(t, "beat-type"), 10) || 4
            };
          }
          const k = child(el, "key");
          if (k && childText(k, "fifths") !== "") fifths = parseInt(childText(k, "fifths"), 10) || 0;
          for (const c of children(el, "clef")) {
            const n = parseInt(c.getAttribute("number") || "1", 10);
            clefs[n] = childText(c, "sign") || "G";
          }
        } else if (name === "sound") {
          const t = parseFloat(el.getAttribute("tempo"));
          if (t && !tempo) tempo = t;
        } else if (name === "direction") {
          const pm = el.getElementsByTagName("per-minute")[0];
          if (pm && !tempo) tempo = parseFloat(pm.textContent) || 0;
          const snd = el.getElementsByTagName("sound")[0];
          if (snd && snd.getAttribute("tempo") && !tempo) {
            tempo = parseFloat(snd.getAttribute("tempo")) || 0;
          }
        } else if (name === "backup") {
          cursor -= (parseFloat(childText(el, "duration")) || 0) / divisions;
        } else if (name === "forward") {
          cursor += (parseFloat(childText(el, "duration")) || 0) / divisions;
        } else if (name === "note") {
          const rest = !!el.getElementsByTagName("rest")[0];
          const chord = !!el.getElementsByTagName("chord")[0];
          const durQ = (parseFloat(childText(el, "duration")) || 0) / divisions;
          if (!durQ) continue; // 倚音、装饰音先跳过
          const start = chord ? lastStart : cursor;
          if (!chord) {
            lastStart = start;
            cursor += durQ;
          }
          const staff = parseInt(childText(el, "staff") || "1", 10);
          const voice = childText(el, "voice") || "1";
          const type = childText(el, "type");
          const dots = el.getElementsByTagName("dot").length;
          if (el.getElementsByTagName("tie").length) hasTie = true;

          let notes = [];
          if (!rest) {
            const pitch = el.getElementsByTagName("pitch")[0];
            if (!pitch) continue;
            const step = childText(pitch, "step");
            const alter = parseInt(childText(pitch, "alter") || "0", 10) || 0;
            const octave = parseInt(childText(pitch, "octave"), 10);
            if (!(step in STEP_SEMI) || !Number.isFinite(octave)) continue;
            const midi = 12 * (octave + 1) + STEP_SEMI[step] + alter;
            notes = [{
              midi,
              step,
              alter,
              octave,
              name: step + (ACC_TEXT[alter] ?? "") + octave,
              spoken: step + (ACC_TEXT[alter] ?? "") + octave,
              solfege: "",
              frequency: round4(440 * Math.pow(2, (midi - 69) / 12))
            }];
          }

          staffSet.add(staff);
          raw.push({
            start: round4(start),
            duration: round4(durQ),
            rest,
            staff,
            voice,
            type,
            dots,
            notes
          });
          end = Math.max(end, start + durQ);
          cursor = Math.max(cursor, 0);
        }
      }

      measures.push({
        number: mEl.getAttribute("number") || String(measures.length + 1),
        duration: round4(Math.max(end, cursor)),
        raw
      });
    }

    parsed.push({ id: partId, name: partNames.get(partId) || "声部", measures, clefs, staffSet });
  }

  const measureCount = Math.max(...parsed.map((p) => p.measures.length));
  const fallbackDuration = time.num * (4 / time.den);
  const durations = new Array(measureCount).fill(0);
  for (const p of parsed) {
    p.measures.forEach((m, i) => {
      durations[i] = Math.max(durations[i], m.duration);
    });
  }
  for (let i = 0; i < measureCount; i += 1) {
    if (!durations[i]) durations[i] = fallbackDuration;
  }

  const starts = [];
  let totalQuarters = 0;
  for (let i = 0; i < measureCount; i += 1) {
    starts.push(totalQuarters);
    totalQuarters += durations[i];
  }

  const outMeasures = [];
  for (let i = 0; i < measureCount; i += 1) {
    outMeasures.push({
      index: i + 1,
      number: (parsed[0].measures[i] && parsed[0].measures[i].number) || String(i + 1),
      start: round4(starts[i]),
      duration: round4(durations[i]),
      events: []
    });
  }

  const partsMap = new Map();
  let noteCount = 0;

  for (const p of parsed) {
    const multiStaff = p.staffSet.size > 1;
    p.measures.forEach((m, i) => {
      const groups = new Map();
      for (const r of m.raw) {
        const key = `${p.id}-s${r.staff}`;
        if (!partsMap.has(key)) {
          const clef = p.clefs[r.staff] || (r.staff === 1 ? "G" : "F");
          let label = p.name;
          let shortName = p.name;
          if (multiStaff) {
            if (clef === "F") { label = "左手（低音）"; shortName = "左手"; }
            else if (clef === "G") { label = "右手（高音）"; shortName = "右手"; }
            else { label = p.name + " · 谱表 " + r.staff; shortName = p.name; }
          }
          partsMap.set(key, {
            key,
            name: label,
            short_name: shortName,
            clef,
            clef_label: clefLabel(clef),
            staff: r.staff,
            source_part: p.id
          });
        }

        const gkey = `${key}|${r.start}|${r.duration}|${r.rest ? 1 : 0}|${r.voice}`;
        let ev = groups.get(gkey);
        if (!ev) {
          ev = {
            start: round4(starts[i] + r.start),
            local_start: r.start,
            duration: r.duration,
            beat: round4(r.start + 1),
            duration_beats: r.duration,
            part: key,
            rest: r.rest,
            voice: r.voice,
            staff: r.staff,
            type: r.type,
            dots: r.dots,
            duration_label: durationLabel(r.type, r.dots, r.duration),
            notes: [],
            display: "",
            id: `m${i + 1}-e${groups.size + 1}`,
            measure: i + 1
          };
          groups.set(gkey, ev);
        }
        if (!r.rest) ev.notes.push(...r.notes);
      }

      for (const ev of groups.values()) {
        if (ev.rest) {
          ev.display = `休止（${ev.duration_label}）`;
        } else {
          ev.display = ev.notes.map((n) => n.name).join(" + ") + `（${ev.duration_label}）`;
          noteCount += ev.notes.length;
        }
        outMeasures[i].events.push(ev);
      }
    });
  }

  for (const m of outMeasures) {
    m.events.sort((a, b) => a.start - b.start || a.part.localeCompare(b.part));
  }

  const parts = Array.from(partsMap.values()).sort((a, b) => a.staff - b.staff || a.key.localeCompare(b.key));
  if (!parts.length) throw new Error("没有解析到任何声部");

  const bpm = tempo || 90;
  const warnings = [];
  if (hasTie) warnings.push("连音线暂未合并，长音可能被重复弹奏");
  if (noteCount === 0) warnings.push("没有解析到音符，请检查文件");

  const timeLabel = `${time.num}/${time.den}`;
  const keyName = KEY_NAMES[fifths] || "";

  return {
    schema: 1,
    id: uid(),
    title,
    composer,
    source_type: "import",
    source_name: "",
    imported_at: new Date().toISOString(),
    tempo_bpm: bpm,
    tempo_label: `每分钟 ${bpm} 拍`,
    time_signature: {
      numerator: time.num,
      denominator: time.den,
      label: timeLabel,
      beat_unit: round4(4 / time.den)
    },
    key: { fifths, mode: "major", name: keyName, signature: "", context: keyName },
    parts,
    measures: outMeasures,
    measure_count: outMeasures.length,
    note_count: noteCount,
    duration_quarters: round4(totalQuarters),
    duration_seconds: round4((totalQuarters * 60) / bpm),
    summary: `${title}。${timeLabel} 拍，每分钟 ${bpm} 拍。共 ${outMeasures.length} 小节，${noteCount} 个音符。`,
    warnings,
    tempo_changes: [{ bpm, measure: 0 }],
    recognized_at: null,
    recognition: null
  };
}

/* ============================================================
 * 界面：乐谱库
 * ============================================================ */
function say(text, urgent = false) {
  const playerVisible = !$("#view-player").hidden;
  const region = urgent
    ? $("#alert-region")
    : playerVisible ? $("#player-status") : $("#library-status");
  region.textContent = "";
  window.setTimeout(() => { region.textContent = text; }, 40);
}

/* 明确按下“朗读 / 逐音”时，用内置语音读，保证一定有声音；
 * 普通状态提示仍走 aria-live，交给旁白。 */
function pickMandarinVoice() {
  const voices = window.speechSynthesis.getVoices();
  const lang = (v) => String(v.lang || "").replace("_", "-").toLowerCase();
  return (
    voices.find((v) => lang(v) === "zh-cn") ||
    voices.find((v) => lang(v).startsWith("zh-cn")) ||
    voices.find((v) => lang(v) === "zh-tw") ||
    voices.find((v) => lang(v) === "zh-sg") ||
    voices.find((v) => lang(v).startsWith("zh") && !lang(v).includes("hk") && !lang(v).includes("yue")) ||
    null
  );
}

function speakText(text) {
  if (!("speechSynthesis" in window)) {
    say(text);
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "zh-CN";
    utterance.rate = 0.95;
    const voice = pickMandarinVoice();
    if (voice) utterance.voice = voice;
    window.speechSynthesis.speak(utterance);
  } catch (err) {
    say(text);
  }
}

function showView(name) {
  const library = $("#view-library");
  const player = $("#view-player");
  const toPlayer = name === "player";
  library.hidden = toPlayer;
  player.hidden = !toPlayer;
  window.scrollTo(0, 0);
  if (toPlayer) {
    const h = $("#p-title");
    h.setAttribute("tabindex", "-1");
    h.focus();
  } else {
    const h = $("#h-library");
    h.setAttribute("tabindex", "-1");
    h.focus();
  }
}

function scoreMeta(score) {
  const parts = (score.parts || []).map((p) => p.short_name || p.name).join(" / ");
  const minutes = Math.floor((score.duration_seconds || 0) / 60);
  const seconds = Math.round((score.duration_seconds || 0) % 60);
  const dur = minutes ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
  return [score.composer, `${score.measure_count} 小节`, `${score.note_count} 个音符`, parts, `约 ${dur}`]
    .filter(Boolean)
    .join(" · ");
}

function renderLibrary() {
  const list = $("#score-list");
  list.innerHTML = "";
  const scores = state.scores;
  $("#empty-state").hidden = scores.length > 0;

  for (const score of scores) {
    const li = document.createElement("li");
    li.className = "score";

    const open = document.createElement("button");
    open.type = "button";
    open.className = "open";
    open.dataset.id = score.id;

    const title = document.createElement("span");
    title.className = "stitle";
    title.textContent = score.title || "未命名乐谱";

    const meta = document.createElement("span");
    meta.className = "smeta";
    meta.textContent = scoreMeta(score);

    open.append(title, meta);
    open.addEventListener("click", () => openScore(score));

    const del = document.createElement("button");
    del.type = "button";
    del.className = "del";
    del.textContent = "删除";
    del.setAttribute("aria-label", `删除《${score.title || "未命名乐谱"}》`);
    del.addEventListener("click", async () => {
      if (!window.confirm(`删除《${score.title || "未命名乐谱"}》？`)) return;
      await dbDelete(score.id);
      await refreshLibrary();
      say("已删除");
    });

    li.append(open, del);
    list.appendChild(li);
  }
}

async function refreshLibrary() {
  state.scores = (await dbAll()).sort((a, b) =>
    String(b.imported_at || "").localeCompare(String(a.imported_at || ""))
  );
  renderLibrary();
}

/* ============================================================
 * 导入
 * ============================================================ */
function validateScore(score) {
  if (!score || typeof score !== "object") throw new Error("不是有效的乐谱文件");
  if (!Array.isArray(score.measures) || !score.measures.length) throw new Error("乐谱里没有小节");
  if (!Array.isArray(score.parts) || !score.parts.length) throw new Error("乐谱里没有声部");
  if (!(score.tempo_bpm > 0)) score.tempo_bpm = 90;
  if (!score.title) score.title = "未命名乐谱";
  if (!(score.duration_seconds > 0)) {
    const q = score.duration_quarters || 0;
    score.duration_seconds = (q * 60) / score.tempo_bpm;
  }
}

function mergeScores(scores) {
  const base = scores[0];
  const parts = base.parts.map((p) => ({ ...p }));
  const measures = [];
  const warnings = [];
  let offset = 0;
  let noteCount = 0;

  scores.forEach((score, si) => {
    const sourceParts = [...score.parts].sort((a, b) => a.staff - b.staff || naturalCompare(a.key, b.key));
    const map = new Map();
    sourceParts.forEach((p, i) => {
      let target = parts.find((x) => x.staff === p.staff && x.clef === p.clef) || parts[i];
      if (!target) {
        target = { ...p, key: `${p.key}#${si}` };
        parts.push(target);
      }
      map.set(p.key, target.key);
    });

    if (sourceParts.length !== base.parts.length) {
      warnings.push(`第 ${si + 1} 个文件的声部数和第一页不同`);
    }
    if (Math.abs((score.tempo_bpm || 90) - (base.tempo_bpm || 90)) > 0.01) {
      warnings.push(`第 ${si + 1} 个文件的速度不同`);
    }
    if (score.time_signature && base.time_signature && score.time_signature.label !== base.time_signature.label) {
      warnings.push(`第 ${si + 1} 个文件的拍号不同`);
    }

    for (const m of score.measures) {
      const newMeasure = {
        index: measures.length + 1,
        number: String(measures.length + 1),
        start: round4(offset + m.start),
        duration: m.duration,
        events: []
      };
      for (const ev of m.events) {
        newMeasure.events.push({
          ...ev,
          start: round4(offset + ev.start),
          part: map.get(ev.part) || parts[0].key,
          measure: newMeasure.index,
          id: `m${newMeasure.index}-e${newMeasure.events.length + 1}`
        });
        if (!ev.rest) noteCount += ev.notes.length;
      }
      measures.push(newMeasure);
    }

    const total = score.duration_quarters ||
      (score.measures.length ? score.measures[score.measures.length - 1].start + score.measures[score.measures.length - 1].duration : 0);
    offset += total;
  });

  const bpm = base.tempo_bpm || 90;
  const title = scores.some((s) => s.title !== base.title) ? `${base.title}（合集）` : base.title;
  const merged = {
    ...base,
    id: uid(),
    title: title || "未命名合集",
    parts,
    measures,
    measure_count: measures.length,
    note_count: noteCount,
    duration_quarters: round4(offset),
    duration_seconds: round4((offset * 60) / bpm),
    tempo_bpm: bpm,
    imported_at: new Date().toISOString(),
    source_type: "merge",
    source_name: "",
    warnings: Array.from(new Set([...(base.warnings || []), ...warnings]))
  };
  merged.summary = `${merged.title}。${merged.time_signature ? merged.time_signature.label : ""} 拍，每分钟 ${bpm} 拍。共 ${merged.measure_count} 小节，${merged.note_count} 个音符。`;
  return merged;
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const parsed = [];
  const failed = [];

  for (const file of files) {
    try {
      if (/\.mxl$/i.test(file.name)) throw new Error("请先解压 .mxl，或导出为 .musicxml");
      if (!/\.(musicxml|xml|json)$/i.test(file.name)) {
        throw new Error("这不是 MusicXML 文件（需要 .musicxml 或 .xml）");
      }
      const text = await file.text();
      const score = /\.json$/i.test(file.name) ? JSON.parse(text) : parseMusicXML(text);
      validateScore(score);
      score.id = uid();
      score.imported_at = new Date().toISOString();
      score.source_name = file.name;
      parsed.push({ file, score });
    } catch (err) {
      failed.push(`${file.name}：${err.message}`);
    }
  }

  if (!parsed.length) {
    if (failed.length) say(`导入失败。${failed[0]}`, true);
    return;
  }

  if (parsed.length === 1) {
    await dbPut(parsed[0].score);
    await refreshLibrary();
    say(`已导入《${parsed[0].score.title}》`);
  } else {
    parsed.sort((a, b) => naturalCompare(a.file.name, b.file.name));
    const list = parsed.map((p, i) => `${i + 1}. ${p.file.name}`).join("\n");
    const merge = window.confirm(
      `检测到 ${parsed.length} 个文件。\n按文件名顺序合并成一首曲子吗？\n\n${list}\n\n点“取消”则分别导入。`
    );

    if (merge) {
      const merged = mergeScores(parsed.map((p) => p.score));
      const generic = /^(page[\s_-]*\d+|\d+)$/i.test(merged.title || "");
      const suggested = generic ? "新曲子" : merged.title;
      const name = window.prompt("给合并后的曲子起个名字：", suggested);
      if (name && name.trim()) merged.title = name.trim();
      merged.source_name = parsed.map((p) => p.file.name).join(" + ");
      await dbPut(merged);
      await refreshLibrary();
      say(`已合并导入《${merged.title}》，共 ${merged.measure_count} 小节`);
    } else {
      for (const p of parsed) await dbPut(p.score);
      await refreshLibrary();
      say(`已分别导入 ${parsed.length} 首乐谱`);
    }
  }

  if (failed.length) {
    say(`有 ${failed.length} 个文件导入失败。${failed[0]}`, true);
  }
}

/* ============================================================
 * 播放器
 * ============================================================ */
function formatTime(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function partName(score, key) {
  const p = score.parts.find((x) => x.key === key);
  return p ? p.short_name || p.name : key;
}

const SOLFEGE = { C: "do", D: "re", E: "mi", F: "fa", G: "sol", A: "la", B: "si" };
const SOLFEGE_ACC = { 1: "升", "-1": "降", 2: "重升", "-2": "重降" };

function solfegeName(note) {
  const base = SOLFEGE[note.step] || note.name;
  return (SOLFEGE_ACC[note.alter] || "") + base;
}

function pitchDisplay(note) {
  return `${solfegeName(note)}（${note.name}）`;
}

function eventNarrative(score, ev) {
  const m = ev.measure;
  const beat = ev.local_start + 1;
  const names = ev.rest ? "休止" : ev.notes.map(solfegeName).join("、");
  return `第 ${m} 小节，第 ${beat} 拍，${partName(score, ev.part)}，${names}，${ev.duration_label}`;
}

function eventDisplay(score, ev) {
  const m = ev.measure;
  const beat = ev.local_start + 1;
  const names = ev.rest ? "休止" : ev.notes.map(pitchDisplay).join("、");
  return `第 ${m} 小节，第 ${beat} 拍，${partName(score, ev.part)}，${names}，${ev.duration_label}`;
}

function updatePlayButton() {
  const btn = $("#btn-play");
  btn.textContent = engine.isPlaying ? "暂停" : "播放";
  if ("mediaSession" in navigator) {
    try {
      navigator.mediaSession.playbackState = engine.isPlaying ? "playing" : "paused";
    } catch (err) {}
  }
}

function currentNoteIndex() {
  if (!state.pitched.length) return 0;
  const posQ = engine.getPosition() / engine.secondsPerQuarter;
  let idx = 0;
  for (let i = 0; i < state.pitched.length; i++) {
    if (state.pitched[i].ev.start <= posQ + 0.01) idx = i;
    else break;
  }
  return idx;
}

function updatePosition() {
  if (!state.current) return;
  const total = state.current.measures.length;
  const idx = clamp(engine.getMeasureIndex(), 0, total - 1);
  $("#p-position").textContent = `第 ${idx + 1} 小节 / 共 ${total} 小节`;
  $("#p-time").textContent = `${formatTime(engine.getPosition())} / ${formatTime(engine.duration)}`;
  $("#rate-label").textContent = `${Math.round(state.rate * 100)}%`;

  const input = $("#measure-input");
  if (input && document.activeElement !== input) input.value = String(idx + 1);

  if (engine.isPlaying && state.pitched.length) {
    const ni = currentNoteIndex();
    if (ni !== state.noteIndex) {
      state.noteIndex = ni;
      $("#note-info").textContent = eventDisplay(state.current, state.pitched[ni].ev);
    }
  }

  if ("mediaSession" in navigator && navigator.mediaSession.setPositionState && state.current) {
    try {
      navigator.mediaSession.setPositionState({
        duration: Math.max(0.1, engine.duration),
        playbackRate: engine.rate,
        position: Math.min(engine.getPosition(), Math.max(0, engine.duration - 0.01))
      });
    } catch (err) {}
  }
}

function renderParts(score) {
  const wrap = $("#parts");
  wrap.innerHTML = "";
  for (const part of score.parts) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    const muted = state.muted.has(part.key);
    btn.textContent = `${part.name}：${muted ? "已静音" : "开"}`;
    btn.setAttribute("aria-pressed", String(!muted));
    btn.addEventListener("click", () => {
      if (state.muted.has(part.key)) state.muted.delete(part.key);
      else state.muted.add(part.key);
      engine.setMutedParts(Array.from(state.muted));
      renderParts(score);
      say(`${part.name}${state.muted.has(part.key) ? "已静音" : "已打开"}`);
    });
    wrap.appendChild(btn);
  }
}

function setCurrentNote(index, announce = true) {
  if (!state.pitched.length) return;
  state.noteIndex = clamp(index, 0, state.pitched.length - 1);
  const item = state.pitched[state.noteIndex];
  $("#note-info").textContent = eventDisplay(state.current, item.ev);
  if (announce) speakText(eventNarrative(state.current, item.ev));
}

function openScore(score) {
  state.current = score;
  state.rate = 1;
  state.loop = false;
  state.metronome = false;
  state.muted = new Set();
  state.noteIndex = 0;
  state.guideParts = [];
  state.mutedBeforeGuide = null;

  engine.stop({ silent: true });
  engine.setScore(score);
  engine.setRate(1);
  engine.setMetronome(false);
  engine.setMutedParts([]);
  engine.setLoopMeasure(null);
  engine.setCountIn(state.countIn);
  engine.setGuideParts([]);
  $("#btn-guide").textContent = "唱谱：关";
  $("#btn-guide").setAttribute("aria-pressed", "false");

  $("#p-title").textContent = score.title || "未命名乐谱";
  const keyName = score.key && score.key.name ? ` · ${score.key.name}` : "";
  $("#p-meta").textContent = `${score.composer ? "作曲：" + score.composer + " · " : ""}${score.time_signature ? score.time_signature.label : ""}${keyName} · ${score.tempo_label || ""}`;
  updateMediaSession(score);

  $("#btn-loop").setAttribute("aria-pressed", "false");
  $("#btn-metronome").setAttribute("aria-pressed", "false");
  $("#btn-countin").setAttribute("aria-pressed", String(state.countIn));
  $("#note-info").textContent = "";

  renderParts(score);

  state.pitched = [];
  score.measures.forEach((m) => {
    m.events.forEach((ev) => {
      if (!ev.rest && ev.notes.length) state.pitched.push({ ev });
    });
  });
  state.pitched.sort((a, b) => a.ev.start - b.ev.start);

  updatePlayButton();
  updatePosition();
  showView("player");
  say(`已打开《${score.title || "未命名乐谱"}》，共 ${score.measures.length} 小节。按播放开始。`);
  if (state.pitched.length) setCurrentNote(0, false);
  engine.ensureContext().then(() => engine._loadVoiceBuffers()).catch(() => {});
}

function syncNoteToPosition() {
  if (!state.pitched.length) return;
  state.noteIndex = currentNoteIndex();
  $("#note-info").textContent = eventDisplay(state.current, state.pitched[state.noteIndex].ev);
}

function stepMeasure(delta) {
  if (!state.current) return;
  const total = state.current.measures.length;
  const idx = clamp(engine.getMeasureIndex() + delta, 0, total - 1);
  engine.seekToMeasure(idx, { autoPlay: engine.isPlaying });
  if (state.loop) engine.setLoopMeasure(idx);
  syncNoteToPosition();
  updatePosition();
  say(`第 ${idx + 1} 小节，共 ${total} 小节`);
}

function jumpToMeasure() {
  if (!state.current) return;
  const input = $("#measure-input");
  const value = parseInt(input.value, 10);
  if (!Number.isFinite(value)) {
    say("请输入小节号", true);
    return;
  }
  const total = state.current.measures.length;
  const idx = clamp(value - 1, 0, total - 1);
  engine.seekToMeasure(idx, { autoPlay: engine.isPlaying });
  if (state.loop) engine.setLoopMeasure(idx);
  syncNoteToPosition();
  input.value = String(idx + 1);
  updatePosition();
  say(`第 ${idx + 1} 小节，共 ${total} 小节`);
}

let wakeLock = null;

async function acquireWakeLock() {
  if (wakeLock || !("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch (err) {
    wakeLock = null;
  }
}

function releaseWakeLock() {
  const lock = wakeLock;
  wakeLock = null;
  if (lock) lock.release().catch(() => {});
}

function updateMediaSession(score) {
  if (!("mediaSession" in navigator) || !("MediaMetadata" in window)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: score.title || "未命名乐谱",
      artist: score.composer || "劳伦斯",
      album: "听见乐谱"
    });
  } catch (err) {}
}

async function togglePlay() {
  try {
    if (engine.isPlaying) {
      engine.pause();
      releaseWakeLock();
    } else {
      await engine.play({ countIn: state.countIn });
      acquireWakeLock();
      say("开始播放");
    }
  } catch (err) {
    say("播放失败：" + err.message, true);
  }
  updatePlayButton();
}

function changeRate(delta) {
  state.rate = clamp(Math.round((state.rate + delta) * 100) / 100, 0.4, 1.5);
  engine.setRate(state.rate);
  updatePosition();
  say(`速度 ${Math.round(state.rate * 100)}%`);
}

function toggleLoop() {
  state.loop = !state.loop;
  const idx = engine.getMeasureIndex();
  engine.setLoopMeasure(state.loop ? idx : null);
  $("#btn-loop").setAttribute("aria-pressed", String(state.loop));
  say(state.loop ? `循环第 ${idx + 1} 小节` : "取消循环");
}

function toggleMetronome() {
  state.metronome = !state.metronome;
  engine.setMetronome(state.metronome);
  $("#btn-metronome").setAttribute("aria-pressed", String(state.metronome));
  say(state.metronome ? "节拍器打开" : "节拍器关闭");
}

function toggleCountIn() {
  state.countIn = !state.countIn;
  engine.setCountIn(state.countIn);
  $("#btn-countin").setAttribute("aria-pressed", String(state.countIn));
  say(state.countIn ? "预备拍打开" : "预备拍关闭");
}

function applyGuide(keys) {
  const btn = $("#btn-guide");
  const list = Array.from(new Set(keys || []));

  if (!list.length) {
    state.guideParts = [];
    engine.setGuideParts([]);
    if (state.mutedBeforeGuide) {
      state.muted = new Set(state.mutedBeforeGuide);
      state.mutedBeforeGuide = null;
      engine.setMutedParts(Array.from(state.muted));
      renderParts(state.current);
    }
    btn.textContent = "唱谱：关";
    btn.setAttribute("aria-pressed", "false");
    say("唱谱关闭");
    return;
  }

  if (!state.guideParts.length) state.mutedBeforeGuide = new Set(state.muted);
  state.guideParts = list;
  state.muted = new Set(state.mutedBeforeGuide || []);
  for (const key of list) state.muted.add(key);
  engine.setGuideParts(list);
  engine.setMutedParts(Array.from(state.muted));

  const both = list.length > 1;
  const label = both ? "双手" : partName(state.current, list[0]);
  btn.textContent = `唱谱：${label}`;
  btn.setAttribute("aria-pressed", "true");
  renderParts(state.current);
  say(both ? "唱双手，两个声部都已静音" : `唱${label}，这个声部已静音，跟着唱`);
}

function cycleGuide() {
  if (!state.current) return;
  const parts = state.current.parts;
  if (!parts.length) return;
  const modes = [[]];
  for (const p of parts) modes.push([p.key]);
  if (parts.length > 1) modes.push(parts.map((p) => p.key));
  const current = state.guideParts.slice().sort().join("|");
  const index = modes.findIndex((m) => m.slice().sort().join("|") === current);
  applyGuide(modes[(index + 1) % modes.length]);
}

async function playCurrentNote() {
  if (!state.pitched.length) return;
  const ev = state.pitched[state.noteIndex].ev;
  try {
    await engine.previewEvent(ev);
  } catch (err) {
    say("试听失败：" + err.message, true);
  }
}

function stepNote(delta) {
  if (!state.pitched.length) return;
  const base = currentNoteIndex();
  const next = clamp(base + delta, 0, state.pitched.length - 1);
  const ev = state.pitched[next].ev;
  engine.seek(ev.start * engine.secondsPerQuarter, { autoPlay: false });
  state.noteIndex = next;
  const item = state.pitched[next];
  setCurrentNote(next, true);
  updatePosition();
  engine.previewEvent(item.ev).catch(() => {});
}

function readMeasure() {
  if (!state.current) return;
  const idx = engine.getMeasureIndex();
  const measure = state.current.measures[idx];
  const byPart = new Map();
  for (const ev of measure.events) {
    if (!byPart.has(ev.part)) byPart.set(ev.part, []);
    byPart.get(ev.part).push(ev);
  }
  const speechChunks = [`第 ${idx + 1} 小节。`];
  const displayChunks = [`第 ${idx + 1} 小节。`];
  for (const [key, events] of byPart) {
    const speech = events
      .map((ev) => (ev.rest ? `休止 ${ev.duration_label}` : `${ev.notes.map(solfegeName).join("、")} ${ev.duration_label}`))
      .join("，");
    const display = events
      .map((ev) => (ev.rest ? `休止 ${ev.duration_label}` : `${ev.notes.map(pitchDisplay).join("、")} ${ev.duration_label}`))
      .join("，");
    speechChunks.push(`${partName(state.current, key)}，${speech}。`);
    displayChunks.push(`${partName(state.current, key)}：${display}。`);
  }
  $("#note-info").textContent = displayChunks.join(" ");
  speakText(speechChunks.join(" "));
}

/* ============================================================
 * 初始化
 * ============================================================ */
const DEMOS = [
  { title: "小星星", files: ["samples/twinkle.musicxml"] },
  { title: "The truth that you leave", files: ["samples/the-truth-that-you-leave.musicxml"] }
];

function renderDemoButtons() {
  const wrap = $("#demo-list");
  if (!wrap) return;
  wrap.innerHTML = "";
  for (const demo of DEMOS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn wide";
    btn.textContent = `内置示例：${demo.title}`;
    btn.addEventListener("click", async () => {
      try {
        await importDemo(demo);
      } catch (err) {
        say("示例导入失败：" + err.message, true);
      }
    });
    wrap.appendChild(btn);
  }
}

async function importDemo(demo) {
  const source = `内置示例：${demo.title}`;
  const existing = (await dbAll()).find((s) => s.source_name === source);
  if (existing) {
    say("示例已经在乐谱库里了");
    return;
  }
  const scores = [];
  for (const file of demo.files) {
    const res = await fetch(file);
    if (!res.ok) throw new Error("示例文件不存在");
    const score = parseMusicXML(await res.text());
    validateScore(score);
    scores.push(score);
  }
  const score = scores.length === 1 ? scores[0] : mergeScores(scores);
  score.title = demo.title;
  score.source_name = source;
  score.imported_at = new Date().toISOString();
  await dbPut(score);
  await refreshLibrary();
  say(`已导入示例《${demo.title}》`);
}

function bindUI() {
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIOS) {
    // iOS 不认识 .musicxml，会把文件灰掉；Android/桌面可以正常过滤。
    $("#file-input").setAttribute("accept", ".musicxml,.xml,application/xml,text/xml");
  }

  $("#btn-import").addEventListener("click", () => $("#file-input").click());

  $("#file-input").addEventListener("change", (e) => {
    importFiles(e.target.files);
    e.target.value = "";
  });

  $("#btn-back").addEventListener("click", () => {
    engine.stop({ silent: true });
    engine.setGuideParts([]);
    state.guideParts = [];
    releaseWakeLock();
    state.current = null;
    updatePlayButton();
    showView("library");
  });

  $("#btn-play").addEventListener("click", togglePlay);
  $("#btn-prev-measure").addEventListener("click", () => stepMeasure(-1));
  $("#btn-next-measure").addEventListener("click", () => stepMeasure(1));
  $("#btn-jump").addEventListener("click", jumpToMeasure);
  $("#measure-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      jumpToMeasure();
    }
  });
  $("#btn-slower").addEventListener("click", () => changeRate(-0.1));
  $("#btn-faster").addEventListener("click", () => changeRate(0.1));
  $("#btn-loop").addEventListener("click", toggleLoop);
  $("#btn-metronome").addEventListener("click", toggleMetronome);
  $("#btn-countin").addEventListener("click", toggleCountIn);
  $("#btn-guide").addEventListener("click", cycleGuide);
  $("#btn-note-prev").addEventListener("click", () => stepNote(-1));
  $("#btn-note-next").addEventListener("click", () => stepNote(1));
  $("#btn-note-play").addEventListener("click", playCurrentNote);
  $("#btn-read-measure").addEventListener("click", readMeasure);

  engine.onStateChange = () => updatePlayButton();
  engine.onEnd = () => { releaseWakeLock(); updatePlayButton(); say("播放结束"); };

  if ("mediaSession" in navigator) {
    const setHandler = (action, handler) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch (err) {}
    };
    setHandler("play", () => togglePlay());
    setHandler("pause", () => {
      if (engine.isPlaying) {
        engine.pause();
        releaseWakeLock();
      }
      updatePlayButton();
    });
    setHandler("previoustrack", () => stepMeasure(-1));
    setHandler("nexttrack", () => stepMeasure(1));
    setHandler("seekbackward", () => {
      engine.seek(clamp(engine.getPosition() - 5, 0, engine.duration));
      updatePosition();
    });
    setHandler("seekforward", () => {
      engine.seek(clamp(engine.getPosition() + 5, 0, engine.duration));
      updatePosition();
    });
    setHandler("seekto", (details) => {
      if (details && Number.isFinite(details.seekTime)) {
        engine.seek(clamp(details.seekTime, 0, engine.duration));
        updatePosition();
      }
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && engine.isPlaying) acquireWakeLock();
  });

  window.setInterval(updatePosition, 250);
}

async function registerSW() {
  if (!("serviceWorker" in navigator)) return;
  if (!location.protocol.startsWith("http")) return;
  try {
    const hadController = Boolean(navigator.serviceWorker.controller);
    const registration = await navigator.serviceWorker.register("sw.js");
    let reloading = false;

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      // 首次安装不刷新；只有“旧版本被新版本接管”时才刷新一次。
      if (!hadController || reloading) return;
      reloading = true;
      window.location.reload();
    });

    const checkForUpdate = () => {
      registration.update().catch(() => {});
    };
    checkForUpdate();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) checkForUpdate();
    });
  } catch (err) {
    // 离线缓存失败不影响正常使用
    console.warn("Service worker 注册失败", err);
  }
}

async function runUiTest() {
  const out = { errors: ERRORS };
  const spoken = [];
  try {
    if ("speechSynthesis" in window) {
      const original = window.speechSynthesis.speak.bind(window.speechSynthesis);
      window.speechSynthesis.speak = (utterance) => {
        spoken.push({
          text: utterance.text,
          lang: utterance.lang,
          voice: utterance.voice ? utterance.voice.lang : null
        });
        try { original(utterance); } catch (err) {}
      };
    }

    const res = await fetch("samples/twinkle.musicxml");
    const score = parseMusicXML(await res.text());
    openScore(score);
    document.querySelector("#btn-note-play").click();
    await new Promise((r) => window.setTimeout(r, 500));
    out.noteInfo = document.querySelector("#note-info").textContent;
    out.playerStatus = document.querySelector("#player-status").textContent;
    out.ctx = engine.ctx ? engine.ctx.state : "none";
    out.previewActive = engine._previewActive ? engine._previewActive.length : -1;

    document.querySelector("#btn-note-next").click();
    await new Promise((r) => window.setTimeout(r, 400));
    out.nextNoteInfo = document.querySelector("#note-info").textContent;

    engine.seekToMeasure(5, { autoPlay: false });
    updatePosition();
    await new Promise((r) => window.setTimeout(r, 150));
    document.querySelector("#btn-note-prev").click();
    await new Promise((r) => window.setTimeout(r, 300));
    out.prevFromMeasureSix = engine.getMeasureIndex() + 1;

    const measureInput = document.querySelector("#measure-input");
    measureInput.value = "7";
    document.querySelector("#btn-jump").click();
    await new Promise((r) => window.setTimeout(r, 250));
    out.jumpedTo = engine.getMeasureIndex() + 1;
    out.inputValue = measureInput.value;

    document.querySelector("#btn-guide").click();
    out.guideParts = Array.from(engine.guideParts);
    out.guideLabel = document.querySelector("#btn-guide").textContent;
    out.guideMuted = out.guideParts.length
      ? out.guideParts.every((k) => engine.isPartMuted(k))
      : null;
    document.querySelector("#btn-play").click();
    await new Promise((r) => window.setTimeout(r, 1400));
    out.playingWithGuide = engine.isPlaying;
    out.voiceBuffers = engine._voiceBuffers ? engine._voiceBuffers.size : -1;
    try {
      const res = await fetch("voices/low/do.wav");
      out.voiceFetch = res.status;
      const ab = await res.arrayBuffer();
      out.voiceBytes = ab.byteLength;
      const buf = await engine.ctx.decodeAudioData(ab);
      out.voiceDur = Math.round(buf.duration * 100) / 100;
    } catch (err) {
      out.voiceFail = String(err);
    }
    out.guideErrors = ERRORS.slice();
    if (engine.isPlaying) document.querySelector("#btn-play").click();
    await new Promise((r) => window.setTimeout(r, 200));

    document.querySelector("#btn-read-measure").click();
    await new Promise((r) => window.setTimeout(r, 400));
    out.readInfo = document.querySelector("#note-info").textContent;
    out.spoken = spoken;
    out.speech = {
      supported: "speechSynthesis" in window,
      speaking: window.speechSynthesis ? window.speechSynthesis.speaking : null,
      voices: window.speechSynthesis ? window.speechSynthesis.getVoices().length : 0
    };
    out.afterErrors = ERRORS.slice();
    out.ok = true;
  } catch (err) {
    out.ok = false;
    out.failure = String((err && err.stack) || err);
  }
  document.querySelector("#selftest").textContent = "UITEST:" + JSON.stringify(out);
}

async function runMergeTest() {
  const out = { errors: ERRORS };
  try {
    const res = await fetch("samples/twinkle.musicxml");
    const xml = await res.text();
    const first = parseMusicXML(xml);
    const second = parseMusicXML(xml);
    second.title = "小星星（第二页）";
    const merged = mergeScores([first, second]);
    out.measures = merged.measure_count;
    out.notes = merged.note_count;
    out.duration = merged.duration_seconds;
    out.parts = merged.parts.length;
    out.warnings = merged.warnings;
    out.secondPageStartsAt = merged.measures[12] ? merged.measures[12].start : null;
    openScore(merged);
    out.ui = {
      title: document.querySelector("#p-title").textContent,
      position: document.querySelector("#p-position").textContent,
      parts: document.querySelectorAll("#parts .btn").length
    };
    out.ok = true;
  } catch (err) {
    out.ok = false;
    out.failure = String((err && err.stack) || err);
  }
  document.querySelector("#selftest").textContent = "MERGETEST:" + JSON.stringify(out);
}

async function runDemoTest() {
  const out = {};
  try {
    await importDemo(DEMOS[1]);
    const all = await dbAll();
    const piece = all.find((s) => s.source_name === `内置示例：${DEMOS[1].title}`);
    out.found = Boolean(piece);
    out.title = piece && piece.title;
    out.measures = piece && piece.measure_count;
    out.notes = piece && piece.note_count;
    out.parts = piece && piece.parts.length;
    out.duration = piece && Math.round(piece.duration_seconds);
    if (piece) {
      openScore(piece);
      out.ui = {
        title: document.querySelector("#p-title").textContent,
        position: document.querySelector("#p-position").textContent,
        parts: document.querySelectorAll("#parts .btn").length
      };
    }
    out.ok = true;
  } catch (err) {
    out.ok = false;
    out.failure = String((err && err.stack) || err);
  }
  document.querySelector("#selftest").textContent = "DEMOTEST:" + JSON.stringify(out);
}

async function runRepeatTest() {
  const out = { errors: ERRORS };
  try {
    const events = [];
    for (let i = 0; i < 4; i += 1) {
      events.push({
        start: i,
        local_start: i,
        duration: 1,
        beat: i + 1,
        duration_beats: 1,
        part: "P1-s1",
        rest: false,
        voice: "1",
        staff: 1,
        type: "quarter",
        dots: 0,
        duration_label: "四分音符",
        notes: [{ midi: 72, step: "C", alter: 0, octave: 5, name: "C5", spoken: "C5", solfege: "do", frequency: 523.25 }],
        display: "C5（四分音符）",
        id: `m1-e${i + 1}`,
        measure: 1
      });
    }
    const score = {
      schema: 1,
      id: "repeat-test",
      title: "重复音测试",
      composer: "",
      tempo_bpm: 90,
      tempo_label: "每分钟 90 拍",
      time_signature: { numerator: 4, denominator: 4, label: "4/4", beat_unit: 1 },
      key: { fifths: 0, name: "C 大调" },
      parts: [{ key: "P1-s1", name: "右手", short_name: "右手", clef: "G", clef_label: "高音谱号", staff: 1 }],
      measures: [{ index: 1, number: "1", start: 0, duration: 4, events }],
      measure_count: 1,
      note_count: 4,
      duration_quarters: 4,
      duration_seconds: 2.67,
      summary: "",
      warnings: []
    };
    openScore(score);
    $("#btn-countin").click();
    $("#btn-guide").click();
    await new Promise((r) => window.setTimeout(r, 2500));
    out.buffersBeforePlay = engine._voiceBuffers.size;
    $("#btn-play").click();
    await new Promise((r) => window.setTimeout(r, 3600));
    out.voiceCalls = engine._voiceCalls;
    out.voiceCount = engine._voiceCount;
    out.eventCount = engine.events.length;
    out.eventStarts = engine.events.map((e) => [Math.round(e.startSec * 100) / 100, e.part, e.notes.length]);
    out.duration = engine.duration;
    out.position = Math.round(engine.getPosition() * 100) / 100;
    out.playing = engine.isPlaying;
    out.guideSet = engine._guideSet;
    out.ok = true;
    if (engine.isPlaying) $("#btn-play").click();
  } catch (err) {
    out.ok = false;
    out.failure = String((err && err.stack) || err);
  }
  document.querySelector("#selftest").textContent = "REPEATTEST:" + JSON.stringify(out);
}

async function runGuideTest() {
  const out = { errors: ERRORS };
  try {
    const mkEvent = (part, start, midi, step, octave, name) => ({
      start,
      local_start: start,
      duration: 1,
      beat: start + 1,
      duration_beats: 1,
      part,
      rest: false,
      voice: "1",
      staff: part.endsWith("s2") ? 2 : 1,
      type: "quarter",
      dots: 0,
      duration_label: "四分音符",
      notes: [{ midi, step, alter: 0, octave, name, spoken: name, solfege: "", frequency: 440 * Math.pow(2, (midi - 69) / 12) }],
      display: `${name}（四分音符）`,
      id: `${part}-${start}`,
      measure: 1
    });
    const events = [
      mkEvent("P1-s1", 0, 72, "C", 5, "C5"),
      mkEvent("P1-s2", 0, 60, "C", 4, "C4")
    ];
    const score = {
      schema: 1,
      id: "guide-test",
      title: "双手唱谱测试",
      composer: "",
      tempo_bpm: 90,
      tempo_label: "每分钟 90 拍",
      time_signature: { numerator: 4, denominator: 4, label: "4/4", beat_unit: 1 },
      key: { fifths: 0, name: "C 大调" },
      parts: [
        { key: "P1-s1", name: "右手", short_name: "右手", clef: "G", staff: 1 },
        { key: "P1-s2", name: "左手", short_name: "左手", clef: "F", staff: 2 }
      ],
      measures: [{ index: 1, number: "1", start: 0, duration: 4, events }],
      measure_count: 1,
      note_count: 2,
      duration_quarters: 4,
      duration_seconds: 2.67,
      summary: "",
      warnings: []
    };

    openScore(score);
    const states = [];
    for (let i = 0; i < 4; i += 1) {
      $("#btn-guide").click();
      states.push({
        parts: Array.from(engine.guideParts),
        label: $("#btn-guide").textContent,
        muted: Array.from(engine._mutedParts).sort()
      });
    }
    out.states = states;
    out.ok = true;
  } catch (err) {
    out.ok = false;
    out.failure = String((err && err.stack) || err);
  }
  document.querySelector("#selftest").textContent = "GUIDETEST:" + JSON.stringify(out);
}

async function boot() {
  bindUI();
  renderDemoButtons();

  const params = new URLSearchParams(location.search);
  if (params.has("selftest")) {
    await runSelftest();
  }
  if (params.has("uitest")) {
    await runUiTest();
  }
  if (params.has("mergetest")) {
    await runMergeTest();
  }
  if (params.has("demotest")) {
    await runDemoTest();
  }
  if (params.has("repeattest")) {
    await runRepeatTest();
  }
  if (params.has("guidetest")) {
    await runGuideTest();
  }

  if (params.has("demo")) {
    try {
      await importDemo(DEMOS[0]);
    } catch (err) {
      console.warn("[pwa] demo import failed", err);
    }
  }

  try {
    await refreshLibrary();
  } catch (err) {
    console.error("[pwa] storage failed", err);
    say("本地存储不可用：" + err.message, true);
  }
  registerSW();
}

async function runSelftest() {
  const out = { errors: ERRORS };
  try {
    const params = new URLSearchParams(location.search);
    const file = params.get("file") || "samples/twinkle.musicxml";
    const res = await fetch(file);
    const xml = await res.text();
    const score = parseMusicXML(xml);
    out.measures = score.measures.length;
    out.notes = score.note_count;
    out.events = score.measures.reduce((n, m) => n + m.events.length, 0);
    out.parts = score.parts.length;
    out.tempo = score.tempo_bpm;
    out.duration = score.duration_seconds;
    out.timeSignature = score.time_signature.label;

    openScore(score);
    out.ui = {
      title: document.querySelector("#p-title").textContent,
      parts: document.querySelectorAll("#parts .btn").length,
      position: document.querySelector("#p-position").textContent,
      playerVisible: !document.querySelector("#view-player").hidden
    };

    engine.setScore(score);
    out.engineDuration = Math.round(engine.duration);
    out.engineMeasure0 = engine.getMeasureIndex();

    engine.seekToMeasure(5, { autoPlay: false });
    out.afterSeek5 = engine.getMeasureIndex();

    engine.setRate(0.5);
    out.rate = engine.rate;

    engine.setLoopMeasure(5);
    out.loop = engine.loopMeasureIndex;

    engine.setMutedParts([score.parts[0].key]);
    out.muted = engine.isPartMuted(score.parts[0].key);

    engine.seekToMeasure(0, { autoPlay: false });
    engine.stop({ silent: true });

    await dbPut(score);
    const stored = await dbAll();
    out.stored = stored.filter((s) => s.id === score.id).length;
    await dbDelete(score.id);
    out.deleted = (await dbAll()).filter((s) => s.id === score.id).length;
    out.storage = storageMode;
    out.layout = {
      viewport: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      buttons: document.querySelectorAll("button").length
    };

    const before = (await dbAll()).length;
    await importFiles([new File([xml], "selftest.musicxml")]);
    const afterImport = await dbAll();
    out.imported = afterImport.length - before;
    const added = afterImport.find((s) => s.source_name === "selftest.musicxml");
    if (added) await dbDelete(added.id);
    await refreshLibrary();

    out.ok = true;
  } catch (err) {
    out.ok = false;
    out.failure = String(err && err.stack || err);
  }
  $("#selftest").textContent = "SELFTEST:" + JSON.stringify(out);
  console.log("SELFTEST", out);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}