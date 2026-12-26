(() => {
  "use strict";

  /* ---------- Constants ---------- */
  const OPS = new Set(["+", "-", "*", "/"]);
  const OP_SYMBOL = { "+": "+", "-": "−", "*": "×", "/": "÷" };
  const MAX_DIGITS = 12;
  const RESULT_DELAY_MS = 500;
  const FEED_MS = 480;
  const DIGIT_DELAY_MS = 45;

  const NUM_BODY = String.raw`(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
  const NUMBER_RE = new RegExp(`^-?${NUM_BODY}$`, "i");
  const NUM_START_RE = new RegExp(`^-?${NUM_BODY}`, "i");
  const NUM_AFTER_RE = new RegExp(`^${NUM_BODY}`, "i");

  const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- Elements ---------- */
  const root = document.documentElement;
  const screenEl = document.getElementById("screen");
  const ledgerEl = document.getElementById("ledger");
  const exprLine = document.getElementById("exprLine");
  const resultLine = document.getElementById("resultLine");
  const digitsEl = document.getElementById("digits");
  const liveResult = document.getElementById("liveResult");
  const tape = document.getElementById("tape");
  const keysEl = document.querySelector(".keys");
  const clearTapeBtn = document.getElementById("clearTape");
  const themeToggle = document.getElementById("themeToggle");
  const themeLabel = document.getElementById("themeLabel");
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const keyButtons = new Map(
    Array.from(keysEl.querySelectorAll("button.key"), (button) => [button.dataset.key, button])
  );

  /* ---------- State ---------- */
  const state = {
    expr: "",
    phase: "input", // input | equation | result
    resultRaw: null,
  };

  let printTimer = null;
  let rollFrame = null;
  let shakeTimer = null;
  let tapeEpoch = 0;

  /* ---------- Safe math (no eval) ---------- */
  // Scans a raw expression into numbers and operators. A leading minus is
  // allowed only on the first number, which covers results like "-9 + 2".
  function scanTokens(raw) {
    const tokens = [];
    let i = 0;

    while (i < raw.length) {
      const rest = raw.slice(i);
      const number = rest.match(i === 0 ? NUM_START_RE : NUM_AFTER_RE);

      if (number) {
        tokens.push(number[0]);
        i += number[0].length;
        continue;
      }

      const ch = raw[i];
      if (OPS.has(ch)) {
        tokens.push(ch);
        i += 1;
        continue;
      }

      return null;
    }

    return tokens;
  }

  function tokenize(raw) {
    const tokens = scanTokens(raw);
    if (!tokens || tokens.length < 3 || tokens.length % 2 === 0) return null;

    for (let i = 1; i < tokens.length; i += 2) {
      if (!OPS.has(tokens[i])) return null;
    }

    return tokens;
  }

  function prettyExpr(raw) {
    const tokens = scanTokens(raw) || [];
    return tokens
      .map((token) => (OPS.has(token) ? OP_SYMBOL[token] : token.replace(/^-/, "−")))
      .join(" ");
  }

  function trimTrailingOps(raw) {
    return raw.replace(/[+\-*/]+$/, "");
  }

  function cleanResult(value) {
    if (!Number.isFinite(value)) return null;

    let number = value;
    if (Object.is(number, -0)) number = 0;

    const abs = Math.abs(number);

    if (abs >= 1e12 || (abs > 0 && abs < 1e-9)) {
      return number
        .toExponential(8)
        .replace(/(\.\d*?)0+e/, "$1e")
        .replace(/\.e/, "e");
    }

    return String(Number(number.toPrecision(12)));
  }

  // Evaluates * and / first, then + and -. Returns null for anything unsafe.
  function evaluateRaw(raw) {
    const cleaned = trimTrailingOps(raw);
    const tokens = tokenize(cleaned);
    if (!tokens) return null;

    let total = 0;
    let sign = 1;
    let term = Number(tokens[0]);

    for (let i = 1; i < tokens.length; i += 2) {
      const op = tokens[i];
      const value = Number(tokens[i + 1]);

      if (op === "*") {
        term *= value;
      } else if (op === "/") {
        if (value === 0) return null;
        term /= value;
      } else {
        total += sign * term;
        sign = op === "+" ? 1 : -1;
        term = value;
      }
    }

    total += sign * term;

    const rawResult = cleanResult(total);
    if (rawResult === null) return null;

    return { raw: rawResult, expr: cleaned };
  }

  function addCommas(raw) {
    const text = String(raw);
    if (/e/i.test(text)) return text;

    const negative = text.startsWith("-");
    const body = negative ? text.slice(1) : text;
    const [whole, fraction] = body.split(".");
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

    return `${negative ? "-" : ""}${grouped}${fraction !== undefined ? `.${fraction}` : ""}`;
  }

  function displayNumber(raw) {
    return addCommas(raw).replace(/^-/, "−");
  }

  function currentNumber(raw) {
    return raw.match(/[0-9.]+$/)?.[0] ?? "";
  }

  /* ---------- Screen rendering ---------- */
  function tokensFragment(raw, animate = false) {
    const fragment = document.createDocumentFragment();
    const tokens = scanTokens(raw) || [];

    tokens.forEach((token, index) => {
      const span = document.createElement("span");

      if (OPS.has(token)) {
        span.className = "token op";
        span.textContent = OP_SYMBOL[token];
      } else {
        span.className = "token num";
        span.textContent = token.replace(/^-/, "−");
      }

      if (animate && index === tokens.length - 1) span.classList.add("is-new");
      fragment.append(span);
    });

    return fragment;
  }

  function showLedgerPreview(raw) {
    const eq = document.createElement("span");
    eq.className = "preview-eq";
    eq.textContent = "=";

    const value = document.createElement("span");
    value.className = "preview-val";
    value.textContent = displayNumber(raw);

    ledgerEl.replaceChildren(eq, value);
  }

  function cancelRoll() {
    if (rollFrame !== null) {
      cancelAnimationFrame(rollFrame);
      rollFrame = null;
    }
  }

  function renderInput(animate = false) {
    cancelRoll();
    screenEl.classList.remove("result-mode", "rolled");
    resultLine.classList.remove("long", "xlong");
    ledgerEl.replaceChildren();

    if (!state.expr) {
      exprLine.textContent = "0";
      return;
    }

    exprLine.replaceChildren(tokensFragment(state.expr, animate));

    const evaluated = evaluateRaw(state.expr);
    if (evaluated) showLedgerPreview(evaluated.raw);
  }

  function startInput(expr, animate = false) {
    state.expr = expr;
    state.phase = "input";
    state.resultRaw = null;
    renderInput(animate);
  }

  function digitsFragment(formatted) {
    const fragment = document.createDocumentFragment();

    for (const ch of formatted) {
      if (/\d/.test(ch)) {
        const column = document.createElement("span");
        column.className = "digit-col";

        const strip = document.createElement("span");
        strip.className = "digit-strip";
        strip.dataset.digit = ch;

        for (let digit = 0; digit <= 9; digit += 1) {
          const cell = document.createElement("span");
          cell.className = "d";
          cell.textContent = String(digit);
          strip.append(cell);
        }

        column.append(strip);
        fragment.append(column);
        continue;
      }

      const char = document.createElement("span");
      const kind =
        ch === "." ? "dot" : ch === "," ? "comma" : ch === "-" ? "sign" : "other";
      char.className = `digit-char ${kind}`;
      char.textContent = ch === "-" ? "−" : ch;
      fragment.append(char);
    }

    return fragment;
  }

  function renderResult(raw) {
    const formatted = addCommas(raw);

    liveResult.textContent =
      (formatted.startsWith("-") ? "minus " : "") + formatted.replace(/^-/, "");

    resultLine.classList.toggle("long", formatted.length > 10 && formatted.length <= 13);
    resultLine.classList.toggle("xlong", formatted.length > 13);

    digitsEl.replaceChildren(digitsFragment(formatted));
    screenEl.classList.remove("rolled");

    // Force the strips back to 0 before each roll.
    void digitsEl.offsetWidth;

    const strips = Array.from(digitsEl.querySelectorAll(".digit-strip"));
    const count = strips.length;

    // Rightmost digit moves first; digits to the left follow one by one.
    strips.forEach((strip, index) => {
      strip.style.transitionDelay = `${(count - 1 - index) * DIGIT_DELAY_MS}ms`;
    });

    cancelRoll();
    rollFrame = requestAnimationFrame(() => {
      rollFrame = null;
      screenEl.classList.add("rolled");
      strips.forEach((strip) => strip.style.setProperty("--d", strip.dataset.digit));
    });
  }

  function finishEquation() {
    if (state.phase !== "equation") return;

    if (printTimer !== null) {
      clearTimeout(printTimer);
      printTimer = null;
    }

    const pretty = prettyExpr(state.expr);
    state.phase = "result";
    state.expr = state.resultRaw;

    ledgerEl.textContent = `${pretty} =`;
    screenEl.classList.add("result-mode");
    renderResult(state.resultRaw);
  }

  /* ---------- Receipt tape ---------- */
  function cancelTapeAnimations() {
    tape.getAnimations({ subtree: true }).forEach((animation) => animation.cancel());
  }

  function printReceipt(exprText, resultText) {
    tapeEpoch += 1;
    cancelTapeAnimations();

    const row = document.createElement("div");
    row.className = "tape-row";

    const left = document.createElement("span");
    left.className = "l";
    left.textContent = exprText;

    const right = document.createElement("span");
    right.className = "r";

    const eq = document.createElement("span");
    eq.className = "eq";
    eq.textContent = "=";

    right.append(eq, document.createTextNode(resultText));
    row.append(left, right);
    tape.append(row);

    // Keep the newest lines so the paper never runs off the screen.
    const limit = window.innerHeight < 680 ? 4 : 6;
    while (tape.children.length > limit) {
      tape.firstElementChild.remove();
    }

    clearTapeBtn.disabled = false;

    if (REDUCED) return;

    // New line fades in, then the paper feeds up smoothly.
    row.animate(
      [
        { opacity: 0, transform: "translateY(6px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration: 260, delay: 110, easing: "ease-out", fill: "backwards" }
    );

    tape.animate(
      [
        { transform: "translate(-50%, 16px) scaleY(0.84)", opacity: 0.7 },
        { transform: "translate(-50%, 0) scaleY(1)", opacity: 1 },
      ],
      { duration: FEED_MS, easing: "cubic-bezier(0.22, 0.8, 0.28, 1)", fill: "none" }
    );
  }

  function shakeScreen() {
    cancelRoll();
    screenEl.classList.remove("shake");
    void screenEl.offsetWidth;
    screenEl.classList.add("shake");

    if (shakeTimer !== null) clearTimeout(shakeTimer);
    shakeTimer = setTimeout(() => {
      shakeTimer = null;
      screenEl.classList.remove("shake");
    }, 440);
  }

  /* ---------- Input actions ---------- */
  function clearAll() {
    if (printTimer !== null) {
      clearTimeout(printTimer);
      printTimer = null;
    }

    screenEl.classList.remove("shake");
    liveResult.textContent = "";
    startInput("");
  }

  function pressDigit(digit) {
    // A digit typed while the answer is rolling starts a fresh sum.
    if (state.phase === "equation") finishEquation();

    if (state.phase === "result") {
      startInput(digit, true);
      return;
    }

    let expr = state.expr;
    const current = currentNumber(expr);

    if (current === "") {
      expr += digit;
    } else if (current === "0") {
      if (digit === "0") return;
      expr = expr.slice(0, -1) + digit;
    } else {
      const digits = (current.match(/\d/g) || []).length;
      if (digits >= MAX_DIGITS) return;
      expr += digit;
    }

    state.expr = expr;
    renderInput(true);
  }

  function pressDecimal() {
    if (state.phase === "equation") finishEquation();

    if (state.phase === "result") {
      startInput("0.", true);
      return;
    }

    const current = currentNumber(state.expr);
    if (current.includes(".")) return;

    state.expr += current === "" ? "0." : ".";
    renderInput(true);
  }

  function pressOperator(op) {
    // An operator after an answer continues the sum with that answer.
    if (state.phase === "equation") finishEquation();

    if (state.phase === "result") {
      startInput(state.resultRaw + op, true);
      return;
    }

    let expr = state.expr;
    if (expr.endsWith(".")) expr = expr.slice(0, -1);
    if (!expr) return;

    const last = expr.slice(-1);
    if (OPS.has(last)) {
      expr = expr.slice(0, -1) + op;
    } else {
      expr += op;
    }

    state.expr = expr;
    renderInput(true);
  }

  function pressPercent() {
    if (state.phase === "equation") finishEquation();

    const current = state.phase === "result" ? state.resultRaw : currentNumber(state.expr);
    if (!current) return;

    const raw = cleanResult(Number(current) / 100);
    if (raw === null) {
      shakeScreen();
      return;
    }

    if (state.phase === "result") {
      state.expr = raw;
      state.resultRaw = raw;
      ledgerEl.textContent = `${displayNumber(current)}% =`;
      screenEl.classList.add("result-mode");
      renderResult(raw);
      return;
    }

    state.expr = state.expr.slice(0, -current.length) + raw;
    renderInput(true);
  }

  function pressBackspace() {
    if (state.phase === "equation") finishEquation();

    if (state.phase === "result") {
      let next = state.expr.slice(0, -1);
      if (!NUMBER_RE.test(next)) next = "0";

      state.expr = next;
      state.resultRaw = next;
      ledgerEl.replaceChildren();
      screenEl.classList.add("result-mode");
      renderResult(next);
      return;
    }

    let expr = state.expr.slice(0, -1);
    if (expr === "-") expr = "";
    state.expr = expr;
    renderInput();
  }

  function pressEquals() {
    if (state.phase === "equation") {
      finishEquation();
      return;
    }

    if (state.phase === "result") return;

    const result = evaluateRaw(state.expr);
    if (!result) {
      // Nothing to solve, or a division by zero.
      shakeScreen();
      return;
    }

    const pretty = prettyExpr(result.expr);
    state.expr = result.expr;
    state.resultRaw = result.raw;
    state.phase = "equation";

    renderInput();
    printReceipt(pretty, addCommas(result.raw));

    if (printTimer !== null) clearTimeout(printTimer);
    printTimer = setTimeout(() => {
      printTimer = null;
      finishEquation();
    }, RESULT_DELAY_MS);
  }

  /* ---------- Tape clear ---------- */
  function clearTape() {
    if (!tape.children.length) return;

    tapeEpoch += 1;
    const epoch = tapeEpoch;

    cancelTapeAnimations();

    if (REDUCED) {
      tape.replaceChildren();
      clearTapeBtn.disabled = true;
      return;
    }

    const animation = tape.animate(
      [
        { transform: "translate(-50%, 0) scaleY(1)", opacity: 1 },
        { transform: "translate(-50%, -10px) scaleY(0.35)", opacity: 0 },
      ],
      { duration: 300, easing: "ease-in", fill: "forwards" }
    );

    animation.onfinish = () => {
      if (epoch !== tapeEpoch) return;
      tape.replaceChildren();
      clearTapeBtn.disabled = true;
      animation.cancel();
    };
  }

  /* ---------- Theme ---------- */
  function setTheme(theme, persist) {
    const isDark = theme === "dark";
    const next = isDark ? "dark" : "light";

    root.dataset.theme = next;
    themeLabel.textContent = isDark ? "Light" : "Dark";
    themeToggle.setAttribute(
      "aria-label",
      isDark ? "Switch to light theme" : "Switch to dark theme"
    );
    themeToggle.setAttribute("aria-pressed", String(isDark));
    themeMeta.setAttribute("content", isDark ? "#0b0b0e" : "#f1f0f5");

    if (persist) {
      try {
        localStorage.setItem("calc-theme", next);
      } catch (_) {
        // Storage can be blocked in private windows; the theme still changes.
      }
    }
  }

  let savedTheme = null;
  try {
    savedTheme = localStorage.getItem("calc-theme");
  } catch (_) {
    savedTheme = null;
  }
  setTheme(savedTheme, false);

  /* ---------- Controls ---------- */
  function flashKey(keyName) {
    const button = keyButtons.get(keyName);
    if (!button) return;

    button.classList.add("is-pressed");
    setTimeout(() => button.classList.remove("is-pressed"), 110);
  }

  keysEl.addEventListener("click", (event) => {
    const button = event.target.closest("button.key");
    if (!button) return;

    const { action, value, op } = button.dataset;

    if (action === "clear") clearAll();
    else if (action === "backspace") pressBackspace();
    else if (action === "percent") pressPercent();
    else if (action === "decimal") pressDecimal();
    else if (action === "equals") pressEquals();
    else if (value !== undefined) pressDigit(value);
    else if (op !== undefined) pressOperator(op);

    // Keep Space from re-triggering a mouse-clicked key. Tab focus is kept.
    if (event.detail > 0) button.blur();
  });

  clearTapeBtn.addEventListener("click", (event) => {
    clearTape();
    if (event.detail > 0) clearTapeBtn.blur();
  });

  themeToggle.addEventListener("click", (event) => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (!document.startViewTransition || still) {
      setTheme(next, true);
    } else {
      // Crossfade the whole page at once, so no part changes before the rest.
      root.classList.add("theme-switching");
      document
        .startViewTransition(() => setTheme(next, true))
        .finished.finally(() => root.classList.remove("theme-switching"));
    }
    if (event.detail > 0) themeToggle.blur();
  });

  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;

    const key = event.key;
    let handled = true;

    if (/^[0-9]$/.test(key)) {
      pressDigit(key);
      flashKey(key);
    } else if (key === "." || key === ",") {
      pressDecimal();
      flashKey(".");
    } else if (OPS.has(key)) {
      pressOperator(key);
      flashKey(key);
    } else if (key === "Enter" || key === "=") {
      pressEquals();
      flashKey("Enter");
    } else if (key === "Backspace") {
      pressBackspace();
      flashKey("Backspace");
    } else if (key === "Escape" || key === "Delete") {
      clearAll();
      flashKey("Escape");
    } else if (key === "%") {
      pressPercent();
      flashKey("%");
    } else {
      handled = false;
    }

    if (handled) event.preventDefault();
  });
})();