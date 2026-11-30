export function formatTime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const remaining = total % 60;
  return `${minutes}:${String(remaining).padStart(2, "0")}`;
}

export function formatSecondsWords(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const remaining = total % 60;
  if (minutes && remaining) return `${minutes} 分 ${remaining} 秒`;
  if (minutes) return `${minutes} 分钟`;
  return `${remaining} 秒`;
}

export function formatBeat(value) {
  const number = Number(value) || 1;
  if (Math.abs(number - Math.round(number)) < 0.05) return String(Math.round(number));
  return number.toFixed(1).replace(/\.0$/, "");
}

export function formatDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

export function sourceLabel(score) {
  if (!score) return "乐谱";
  if (score.is_demo || score.source_type === "demo") return "示例乐谱";
  if (score.source_type === "pdf") return "PDF 识别";
  if (score.source_type === "musicxml") return "MusicXML";
  if (score.source_type === "image") return "扫描识别";
  return "乐谱";
}

export function displayNote(note, naming = "both") {
  if (!note) return "";
  if (naming === "solfege") return `${note.solfege}${note.octave}`;
  if (naming === "letter") return note.name;
  return `${note.name}（${note.solfege}）`;
}

export function spokenNote(note, naming = "both") {
  if (!note) return "";
  const letter = note.spoken;
  const solfege = `${note.solfege}${note.octave}`;
  if (naming === "solfege") return solfege;
  if (naming === "letter") return letter;
  return `${letter}，${note.solfege}`;
}

export function displayEvent(event, naming = "both", { partName = "" } = {}) {
  const prefix = partName ? `${partName}：` : "";
  if (event.rest) return `${prefix}休止（${event.duration_label}）`;
  const notes = event.notes.map((note) => displayNote(note, naming)).join("、");
  const chord = event.notes.length > 1 ? "和弦 " : "";
  return `${prefix}${chord}${notes}（${event.duration_label}）`;
}

export function beatNarrative(event) {
  return `第 ${formatBeat(event.beat)} 拍`;
}

export function eventNarrative(event, naming = "both", { partName = "", includeMeasure = null } = {}) {
  const pieces = [];
  if (includeMeasure) pieces.push(`第 ${includeMeasure} 小节`);
  pieces.push(beatNarrative(event));
  if (event.rest) {
    pieces.push(`休止，${event.duration_label}，${formatBeats(event.duration_beats)}`);
    return pieces.join("，") + "。";
  }
  if (event.notes.length > 1) {
    pieces.push(`和弦：${event.notes.map((note) => spokenNote(note, naming)).join("、")}`);
  } else {
    pieces.push(spokenNote(event.notes[0], naming));
  }
  if (partName) pieces.push(partName);
  pieces.push(`${event.duration_label}，${formatBeats(event.duration_beats)}`);
  return pieces.join("，") + "。";
}

export function formatBeats(value) {
  const number = Number(value) || 0;
  if (Math.abs(number - Math.round(number)) < 0.05) return `${Math.round(number)} 拍`;
  return `${number.toFixed(2).replace(/0$/, "")} 拍`;
}

export function measureNarrative(measure, score, naming = "both") {
  const parts = new Map((score?.parts || []).map((part) => [part.key, part.name]));
  const byPart = new Map();
  for (const event of measure.events) {
    if (!byPart.has(event.part)) byPart.set(event.part, []);
    byPart.get(event.part).push(event);
  }
  const pieces = [`第 ${measure.index} 小节`, `${formatBeats(measure.duration_beats)}`];
  if (!byPart.size) {
    pieces.push("这一小节没有识别到音符。");
    return pieces.join("，") + "。";
  }
  for (const [partKey, events] of byPart) {
    const name = parts.get(partKey) || "声部";
    const eventTexts = events.slice(0, 8).map((event) => {
      if (event.rest) return `第 ${formatBeat(event.beat)} 拍休止`;
      const notes = event.notes.map((note) => spokenNote(note, naming)).join("、");
      return `第 ${formatBeat(event.beat)} 拍 ${notes}，${event.duration_label}`;
    });
    if (events.length > 8) eventTexts.push(`另有 ${events.length - 8} 个事件`);
    pieces.push(`${name}：${eventTexts.join("；")}`);
  }
  return pieces.join("。") + "。";
}

export function measurePreview(measure, naming = "both", limit = 10) {
  if (!measure.events.length) return "空小节";
  const items = [];
  for (const event of measure.events) {
    if (event.rest) continue;
    items.push(event.notes.map((note) => displayNote(note, naming)).join("+"));
    if (items.length >= limit) break;
  }
  if (!items.length) return `${measure.rest_count} 个休止`;
  return items.join(" · ");
}

export function partNameMap(score) {
  return new Map((score?.parts || []).map((part) => [part.key, part.name]));
}

export function measureIndexAtQuarters(score, quarters) {
  if (!score?.measures?.length) return 0;
  const position = Math.max(0, Number(quarters) || 0);
  let low = 0;
  let high = score.measures.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const measure = score.measures[mid];
    if (position < measure.start) high = mid - 1;
    else if (position >= measure.start + measure.duration) low = mid + 1;
    else return mid;
  }
  return Math.max(0, Math.min(score.measures.length - 1, low));
}

export function flattenEvents(score) {
  const events = [];
  for (const measure of score?.measures || []) {
    for (const event of measure.events) {
      events.push({ ...event, measureIndex: measure.index, measureStart: measure.start, measureDuration: measure.duration });
    }
  }
  events.sort((a, b) => a.start - b.start || (a.rest === b.rest ? 0 : a.rest ? 1 : -1));
  return events;
}

export function eventIndexAtQuarters(events, quarters) {
  const position = Math.max(0, Number(quarters) || 0);
  let low = 0;
  let high = events.length - 1;
  let result = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const event = events[mid];
    if (event.start <= position) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  // Prefer the event that is actually sounding, otherwise the next one.
  for (let index = result; index < events.length; index += 1) {
    const event = events[index];
    if (event.start + event.duration > position || index === events.length - 1) return index;
  }
  return result;
}

export function firstPitchedEventIndex(events, fromIndex = 0) {
  for (let index = Math.max(0, fromIndex); index < events.length; index += 1) {
    if (!events[index].rest && events[index].notes.length) return index;
  }
  return Math.max(0, events.length - 1);
}

export function noteCountLabel(count) {
  return `${count} 个音符`;
}

export function partCountLabel(count) {
  return `${count} 个声部`;
}

export function scoreMetaRows(score) {
  return [
    ["调号", score.key?.context || score.key?.name || "未指定"],
    ["拍号", `${score.time_signature?.label || "4/4"} 拍`],
    ["速度", score.tempo_label || `每分钟 ${score.tempo_bpm} 拍`],
    ["长度", formatSecondsWords(score.duration_seconds)],
    ["小节", `${score.measure_count} 小节`],
    ["音符", `${score.note_count} 个`],
    ["声部", (score.parts || []).map((part) => part.name).join("、")],
  ];
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
