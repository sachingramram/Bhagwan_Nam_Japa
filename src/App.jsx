import { useEffect, useMemo, useRef, useState } from "react";

const getSpeechRecognition = () =>
  window.SpeechRecognition || window.webkitSpeechRecognition || null;

// Devanagari friendly normalization
const normalizeText = (t) =>
  (t || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

// Strict exact token sequence (non-overlapping)
function countStrict(cleanedChunk, normTarget) {
  if (!cleanedChunk || !normTarget) return 0;
  const words = cleanedChunk.split(" ");
  const targetWords = normTarget.split(" ");
  const TW = targetWords.length;

  if (TW === 1) {
    let c = 0;
    for (const w of words) if (w === normTarget) c++;
    return c;
  } else {
    let c = 0;
    for (let i = 0; i <= words.length - TW; i++) {
      let ok = true;
      for (let j = 0; j < TW; j++) {
        if (words[i + j] !== targetWords[j]) { ok = false; break; }
      }
      if (ok) { c++; i += TW - 1; }
    }
    return c;
  }
}

// Loose: ignore spaces (e.g., “सीता राम” ~ “सीताराम”)
function countLoose(cleanedChunk, normTarget) {
  if (!cleanedChunk || !normTarget) return 0;
  const hay = cleanedChunk.replace(/\s+/g, "");
  const needle = normTarget.replace(/\s+/g, "");
  if (!needle) return 0;

  let c = 0, idx = 0;
  while (true) {
    const k = hay.indexOf(needle, idx);
    if (k === -1) break;
    c++;
    idx = k + needle.length; // non-overlapping
  }
  return c;
}

const PRESETS = [
  "सीता राम",
  "राम",
  "ओम नमः शिवाय",
  "राधा",
  "हरे कृष्ण",
  "जय श्री राम",
  "जय माता दी",
  "जय हनुमान",
];

const STORAGE = {
  target: "japa_target",
  count: "japa_count",
  loose: "japa_loose",
  transcript: "japa_transcript",
};

export default function App() {
  const SR = useMemo(getSpeechRecognition, []);
  const recognizerRef = useRef(null);

  const [supported] = useState(!!SR);
  const [isListening, setIsListening] = useState(false);

  // Persistent state
  const [targetWord, setTargetWord] = useState(
    () => localStorage.getItem(STORAGE.target) || "सीता राम"
  );
  const [count, setCount] = useState(
    () => Number(localStorage.getItem(STORAGE.count) || 0)
  );
  const [trackedTranscript, setTrackedTranscript] = useState(
    () => localStorage.getItem(STORAGE.transcript) || ""
  );
  const [looseMode, setLooseMode] = useState(
    () => (localStorage.getItem(STORAGE.loose) ?? "true") === "true"
  );

  const [lang, setLang] = useState("hi-IN"); // Hindi default
  const [lastHeard, setLastHeard] = useState("");

  // LIVE interim preview for instant UI
  const [liveMatches, setLiveMatches] = useState(0);
  const [livePreviewTranscript, setLivePreviewTranscript] = useState("");

  // Popup (center) for mala complete (3 sec) + Bell sound
  const [showBlessing, setShowBlessing] = useState(false);
  const [completedMalas, setCompletedMalas] = useState(0);
  const popupTimerRef = useRef(null);
  const audioCtxRef = useRef(null);

  const openMalaPopup = (malaNo) => {
    if (popupTimerRef.current) clearTimeout(popupTimerRef.current);
    setCompletedMalas(malaNo);
    setShowBlessing(true);
    popupTimerRef.current = setTimeout(() => setShowBlessing(false), 3000); // 3 sec
  };

  // Soft bell (ghanti) using Web Audio API
  const ringBell = () => {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = audioCtxRef.current || new Ctx();
      audioCtxRef.current = ctx;
      const now = ctx.currentTime;

      const master = ctx.createGain();
      master.gain.setValueAtTime(0.001, now);
      master.gain.exponentialRampToValueAtTime(0.45, now + 0.03);
      master.gain.exponentialRampToValueAtTime(0.0001, now + 1.9);
      master.connect(ctx.destination);

      const partial = (freq, gain) => {
        const o = ctx.createOscillator();
        o.type = "sine";
        o.frequency.setValueAtTime(freq, now);
        const g = ctx.createGain();
        g.gain.setValueAtTime(gain, now);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 1.9);
        o.connect(g).connect(master);
        o.start(now);
        o.stop(now + 2.0);
      };

      // bell-like partials
      partial(660, 0.75);
      partial(990, 0.28);
      partial(1320, 0.18);
    } catch { }
  };

  // Persist
  useEffect(() => { localStorage.setItem(STORAGE.target, targetWord); }, [targetWord]);
  useEffect(() => { localStorage.setItem(STORAGE.count, String(count)); }, [count]);
  useEffect(() => { localStorage.setItem(STORAGE.loose, String(looseMode)); }, [looseMode]);
  useEffect(() => { localStorage.setItem(STORAGE.transcript, trackedTranscript); }, [trackedTranscript]);

  useEffect(() => () => {
    if (popupTimerRef.current) clearTimeout(popupTimerRef.current);
  }, []);

  // Reset when target changes
  useEffect(() => {
    setCount(0);
    setTrackedTranscript("");
    setLastHeard("");
    setLiveMatches(0);
    setLivePreviewTranscript("");
    setShowBlessing(false);
  }, [targetWord]);

  // Speech handling
  useEffect(() => {
    if (!SR) return;
    const rec = new SR();
    recognizerRef.current = rec;

    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = lang;

    rec.onresult = (e) => {
      let finalChunk = "";
      let interimChunk = "";

      for (let i = e.resultIndex; i < e.results.length; i++) {
        const { transcript } = e.results[i][0];
        if (e.results[i].isFinal) finalChunk += " " + transcript;
        else interimChunk += " " + transcript;
      }

      const normTarget = normalizeText(targetWord);
      if (!normTarget) return;

      // Commit finals (authoritative count) + popup + bell
      if (finalChunk) {
        const cleanedFinal = normalizeText(finalChunk);
        if (cleanedFinal) {
          const matchesFinal = looseMode
            ? countLoose(cleanedFinal, normTarget)
            : countStrict(cleanedFinal, normTarget);

          if (matchesFinal > 0) {
            setCount((c) => {
              const next = c + matchesFinal;
              if (Math.floor(next / 108) > Math.floor(c / 108)) {
                ringBell();                            // 🔔 ghanti
                openMalaPopup(Math.floor(next / 108)); // center popup 3s
              }
              return next;
            });
            setLastHeard(normTarget);
            setTrackedTranscript((prev) =>
              (prev + " " + Array(matchesFinal).fill(normTarget).join(" ")).trim()
            );
          }
        }
      }

      // Live interim preview (instant feel)
      if (interimChunk) {
        const cleanedInterim = normalizeText(interimChunk);
        const matchesInterim = looseMode
          ? countLoose(cleanedInterim, normTarget)
          : countStrict(cleanedInterim, normTarget);

        setLiveMatches(matchesInterim);
        setLivePreviewTranscript(
          matchesInterim > 0 ? Array(matchesInterim).fill(normTarget).join(" ") : ""
        );
        if (matchesInterim > 0) setLastHeard(normTarget);
      } else {
        setLiveMatches(0);
        setLivePreviewTranscript("");
      }
    };

    rec.onend = () => {
      if (isListening) {
        try { rec.start(); } catch { }
      }
    };

    rec.onerror = (e) => {
      console.error("Speech error:", e.error);
    };

    return () => {
      try { rec.stop(); } catch { }
      recognizerRef.current = null;
    };
  }, [SR, lang, targetWord, looseMode, isListening]);

  const start = () => {
    if (!recognizerRef.current) return;
    try {
      recognizerRef.current.lang = lang;
      recognizerRef.current.start();
      setIsListening(true);
    } catch { }
  };

  const stop = () => {
    if (!recognizerRef.current) return;
    recognizerRef.current.stop();
    setIsListening(false);
    setLiveMatches(0);
    setLivePreviewTranscript("");
  };

  const resetAll = () => {
    setIsListening(false);
    try { recognizerRef.current?.stop(); } catch { }
    setCount(0);
    setTrackedTranscript("");
    setLastHeard("");
    setLiveMatches(0);
    setLivePreviewTranscript("");
    setShowBlessing(false);
  };

  // Live display values
  const displayCount = count + liveMatches;
  const displayTranscript = (trackedTranscript + " " + livePreviewTranscript).trim();

  // Mala math for ring + bars
  const malas = Math.floor(displayCount / 108);
  const bead = displayCount % 108;
  const ringDeg = (bead / 108) * 360;

  // Beads strip (27 visible)
  const visibleBeads = 27;
  const segProgress = bead % visibleBeads;

  return (
    <div className="app">
      {/* Center popup (3s) on mala complete */}
      {showBlessing && (
        <div
          className="popup-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setShowBlessing(false)}
        >
          <div className="popup-card" onClick={(e) => e.stopPropagation()}>
            <div className="popup-emoji" aria-hidden="true">🪔</div>
            <h3>माला पूर्ण!</h3>
            <p>कुल मालाएँ: <b>{completedMalas}</b></p>
            <button onClick={() => setShowBlessing(false)} className="popup-btn">ॐ</button>
          </div>
        </div>
      )}

      <header className="hero">
        <div className={`om ${isListening ? "pulse" : ""}`} aria-hidden="true">🕉️</div>
        <h1>🚩भगवान नाम जप🚩</h1>
        <p className="tag">“नाम जप ही परम साधना है”</p>
      </header>

      {!supported && (
        <div className="warning">
          आपका ब्राउज़र Web Speech API सपोर्ट नहीं करता। कृपया डेस्कटॉप Chrome/Edge आज़माएँ।
        </div>
      )}

      <section className="controls card">
        <div className="row wrap">
          <div className="field">
            <label>भाषा</label>
            <select
              value={lang}
              onChange={(e) => setLang(e.target.value)}
              disabled={isListening}
            >
              <option value="hi-IN">हिंदी (भारत)</option>
              <option value="en-IN">English (India)</option>
              <option value="en-US">English (US)</option>
            </select>
          </div>

          <label className="toggle">
            <input
              type="checkbox"
              checked={looseMode}
              onChange={(e) => setLooseMode(e.target.checked)}
              disabled={isListening}
            />
            <span>लूज़ मोड (जुड़े शब्द भी गिने)</span>
          </label>

          <div className="btns">
            <button onClick={start} disabled={!supported || isListening}>▶️ जप शुरू करें</button>
            <button onClick={stop} disabled={!supported || !isListening}>⏹️ रोकें</button>
            <button onClick={resetAll}>🔄 रीसेट</button>
          </div>
        </div>

        <div className="presets">
          {PRESETS.map((p) => (
            <button
              key={p}
              className={`chip ${normalizeText(p) === normalizeText(targetWord) ? "active" : ""}`}
              onClick={() => setTargetWord(p)}
              disabled={isListening}
              title={`${p} चुनें`}
            >
              {p}
            </button>
          ))}
        </div>

        <div className="row">
          <div className="field grow">
            <label>जिस नाम/मंत्र का जप करना है</label>
            <input
              value={targetWord}
              onChange={(e) => setTargetWord(e.target.value)}
              placeholder="उदा. सीता राम / ॐ नमः शिवाय"
            />
            <small className="hint">लाइव काउंट, रिंग, बार और बीड्स तुरन्त अपडेट होंगे 🔥</small>
          </div>
          <div className="badge big pop">{displayCount}</div>
        </div>

        <small className="muted">
          टिप: “लूज़ मोड” चालू होने पर “सीता राम” बोलने पर “सीताराम” भी माना जाएगा।
        </small>
      </section>

      <section className="grid">
        <div className="card">
          <h2>माला प्रगति</h2>

          {/* Round circle counter (ring) */}
          <div className="ring-wrap">
            <div
              className="ring"
              style={{
                background: `conic-gradient(var(--saffron) ${ringDeg}deg, rgba(255,255,255,.08) 0deg)`
              }}
              aria-label="माला रिंग प्रगति"
            >
              <div className="ring-hole">
                <div className="ring-label">{bead}/108</div>
              </div>
            </div>
          </div>

          {/* Count progress bar */}
          <div className="progress" style={{ marginTop: 10 }}>
            <div
              className="bar"
              style={{ width: `${(bead / 108) * 100}%` }}
              aria-label="काउंट प्रोग्रेस"
            />
          </div>

          {/* Beads strip (27 beads view) */}
          <div className="mala" style={{ marginTop: 12 }}>
            <div>पूर्ण मालाएँ: <b>{malas}</b></div>
            <div>वर्तमान मनका: <b>{bead} / 108</b></div>
          </div>
          <div className="beads">
            {Array.from({ length: 27 }).map((_, i) => (
              <span key={i} className={`bead ${i < (bead % 27) ? "on" : ""}`} />
            ))}
          </div>
        </div>

        <div className="card">
          <h2>जप (केवल चुना हुआ मंत्र)</h2>
          <div className="transcript">
            {displayTranscript || <span className="muted">— अभी तक जप दर्ज नहीं —</span>}
          </div>
          <div className="status">
            <span className={`dot ${isListening ? "on" : "off"}`} />
            {isListening ? "सुन रहा है…" : "रुका हुआ"}
            {lastHeard ? <span className="last"> • अंतिम मिलान: <b>{lastHeard}</b></span> : null}
          </div>
        </div>
      </section>

      <footer>
        <small>यह ऐप Web Speech API का उपयोग करता है। बेहतर परिणाम के लिए शांत वातावरण और स्पष्ट उच्चारण रखें।</small>
        <small> सचिन पाल आपका ध्न्यवाद करता है 🙏</small>
      </footer>
    </div>
  );
}
