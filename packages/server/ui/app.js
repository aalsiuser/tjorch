// tjorch web UI. No framework, no build step: hash routes, fetch, and a small element helper.

const app = document.getElementById("app");
const TOKEN_KEY = "tjorch.token";

// The operator token arrives once in the URL fragment (`tjorch open` prints that link).
const fromHash = /[#&]token=([^&]+)/.exec(location.hash);
if (fromHash) {
  localStorage.setItem(TOKEN_KEY, decodeURIComponent(fromHash[1]));
  history.replaceState(null, "", location.pathname + "#/");
}

/** h("div", { class: "x", onclick }, child, "text") — text is always inserted as text, never HTML. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === false || value == null) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key in el && key !== "list") el[key] = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === false || child == null) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${localStorage.getItem(TOKEN_KEY) ?? ""}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw Object.assign(new Error("unauthorized"), { unauthorized: true });
  if ((res.headers.get("content-type") ?? "").startsWith("text/plain")) return res.text();
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
  return data;
}

/** Uploads one file as an attachment of a task. The body is the file itself. */
async function upload(taskId, file) {
  const res = await fetch(`/api/tasks/${taskId}/attachments?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { authorization: `Bearer ${localStorage.getItem(TOKEN_KEY) ?? ""}`, "content-type": file.type || "application/octet-stream" },
    body: file,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${file.name}: ${data.error ?? `upload failed (${res.status})`}`);
  return data.attachment;
}
const uploadAll = async (taskId, files) => {
  for (const file of files) await upload(taskId, file);
};

// ---------------------------------------------------------------- markdown

/**
 * Agents write Markdown (questions, results, turn output). This renders the common subset —
 * headings, lists, quotes, code, bold/italic, links — by building DOM nodes, never innerHTML,
 * so agent text can't inject markup.
 */
function md(text) {
  const root = h("div", { class: "md" });
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const isBlank = (l) => /^\s*$/.test(l);
  const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const startsBlock = (l) => /^\s*(```|~~~|#{1,6}\s|>|([-*_])\s*\2\s*\2[\s\-*_]*$)/.test(l) || listItem.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }
    const fence = /^\s*(```|~~~)\s*(\S*)/.exec(line);
    if (fence) {
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      i++;
      root.append(h("pre", { class: "code" }, h("code", null, body.join("\n"))));
      continue;
    }
    const heading = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      root.append(h(`h${Math.min(6, heading[1].length + 2)}`, null, inline(heading[2])));
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { root.append(h("hr")); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ""));
      root.append(h("blockquote", null, [...md(body.join("\n")).childNodes]));
      continue;
    }
    if (listItem.test(line)) {
      const items = [];
      for (; i < lines.length; i++) {
        const m = listItem.exec(lines[i]);
        if (m) { items.push({ indent: m[1].replace(/\t/g, "  ").length, ordered: /\d/.test(m[2]), start: parseInt(m[2], 10), text: m[3] }); continue; }
        // A wrapped line continues the previous item; a blank line followed by another item keeps the list going.
        if (!isBlank(lines[i]) && !startsBlock(lines[i]) && /^\s+/.test(lines[i])) { items[items.length - 1].text += "\n" + lines[i].trim(); continue; }
        if (isBlank(lines[i]) && i + 1 < lines.length && listItem.test(lines[i + 1])) continue;
        break;
      }
      root.append(buildList(items, 0).el);
      continue;
    }
    const para = [];
    for (; i < lines.length && !isBlank(lines[i]) && !(para.length && startsBlock(lines[i])); i++) para.push(lines[i]);
    root.append(h("p", null, para.flatMap((l, k) => (k ? [h("br"), ...inline(l.trim())] : inline(l.trim())))));
  }
  return root;
}

/** Turns a flat run of list items into nested <ul>/<ol> by indentation. */
function buildList(items, from) {
  const first = items[from];
  const el = h(first.ordered ? "ol" : "ul", { start: first.ordered && first.start !== 1 ? first.start : null });
  let i = from;
  while (i < items.length && items[i].indent >= first.indent) {
    if (items[i].indent > first.indent) {
      const nested = buildList(items, i);
      (el.lastChild ?? el.appendChild(h("li"))).append(nested.el);
      i = nested.next;
      continue;
    }
    el.append(h("li", null, items[i].text.split("\n").flatMap((l, k) => (k ? [h("br"), ...inline(l)] : inline(l)))));
    i++;
  }
  return { el, next: i };
}

/** Inline Markdown: `code`, **bold**, *italic*, [text](url) and bare http(s) links. */
function inline(text) {
  const out = [];
  const re = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*]+?)\*\*|__([^_]+?)__|(?<![\w*])\*(?!\s)([^*]+?)\*(?!\w)|(?<!\w)_(?!\s)([^_]+?)_(?!\w)|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(h("code", null, m[2]));
    else if (m[3] ?? m[4]) out.push(h("strong", null, inline(m[3] ?? m[4])));
    else if (m[5] ?? m[6]) out.push(h("em", null, inline(m[5] ?? m[6])));
    else if (m[7]) out.push(safeHref(m[8]) ? h("a", { href: m[8], target: "_blank", rel: "noopener" }, inline(m[7])) : m[0]);
    else if (m[9]) out.push(h("a", { href: m[9], target: "_blank", rel: "noopener" }, m[9]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
const safeHref = (url) => /^(https?:\/\/|#|\/)/.test(url);

/**
 * Older agents pass a question as one shell argument, so "(A) … (B) … (C) …" arrives on one line.
 * When a single-line text holds two or more such markers in order, put each choice on its own line.
 */
function outline(text) {
  const t = String(text ?? "");
  if (t.includes("\n")) return t;
  const marks = [...t.matchAll(/(?:^|\s)\(([A-Za-z]|\d{1,2})\)\s/g)];
  const seq = [];
  for (const m of marks) {
    const want = seq.length === 0 ? null : seq[seq.length - 1].key;
    const key = m[1];
    const next = want === null ? /^(a|A|1)$/.test(key) : /\d/.test(key) ? Number(key) === Number(want) + 1 : key.charCodeAt(0) === want.charCodeAt(0) + 1;
    if (next) seq.push({ key, at: m.index + (m[0].startsWith("(") ? 0 : 1) });
  }
  if (seq.length < 2) return t;
  const parts = [t.slice(0, seq[0].at).trim()];
  seq.forEach((s, i) => parts.push(`- **(${s.key})** ${t.slice(s.at + s.key.length + 2, seq[i + 1]?.at ?? t.length).trim()}`));
  return parts.filter(Boolean).join("\n\n").replace(/\n\n- /g, "\n- ").replace(/^- /, "- ");
}

// ---------------------------------------------------------------- attachments

/** Files picked but not sent yet. While there are any, the background refresh leaves the page alone. */
let pendingFiles = 0;
const isImage = (type) => /^image\/(png|jpeg|gif|webp)$/.test(type);
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/**
 * A place to add files to whatever form it sits in: "Attach files", pasting a screenshot into
 * `pasteTarget`, or dropping files on the form. `files()` is what to upload; `clear()` after sending.
 */
function attachBox(pasteTarget) {
  let files = [];
  const list = h("div", { class: "attach-list" });
  const input = h("input", { type: "file", multiple: true, class: "attach-input", onchange: () => (add([...input.files]), (input.value = "")) });
  const draw = () => {
    list.replaceChildren(
      ...files.map((file, i) =>
        h(
          "span",
          { class: "attach-chip", title: `${file.name} (${size(file.size)})` },
          isImage(file.type) ? h("img", { src: URL.createObjectURL(file), alt: "" }) : null,
          h("span", { class: "attach-name" }, file.name),
          h("button", { type: "button", class: "attach-remove", title: "Remove", onclick: () => remove(i) }, "×"),
        ),
      ),
    );
  };
  const add = (more) => {
    const before = files.length;
    files = [...files, ...more];
    pendingFiles += files.length - before;
    draw();
  };
  const remove = (i) => {
    files.splice(i, 1);
    pendingFiles = Math.max(0, pendingFiles - 1);
    draw();
  };
  const el = h(
    "div",
    { class: "attach" },
    h("button", { type: "button", onclick: () => input.click() }, "Attach files"),
    h("span", { class: "attach-hint" }, "or paste a screenshot / drop files here"),
    input,
    list,
  );
  pasteTarget?.addEventListener("paste", (e) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    e.preventDefault();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    add(pasted.map((f, i) => (f.name && f.name !== "image.png" ? f : new File([f], `screenshot-${stamp}${pasted.length > 1 ? "-" + (i + 1) : ""}.${(f.type.split("/")[1] || "png").replace("jpeg", "jpg")}`, { type: f.type }))));
  });
  return {
    el,
    files: () => files,
    /** Lets a whole form take dropped files. */
    dropOn(form) {
      form.addEventListener("dragover", (e) => {
        if (![...(e.dataTransfer?.types ?? [])].includes("Files")) return;
        e.preventDefault();
        form.classList.add("dropping");
      });
      form.addEventListener("dragleave", () => form.classList.remove("dropping"));
      form.addEventListener("drop", (e) => {
        form.classList.remove("dropping");
        if (!e.dataTransfer?.files.length) return;
        e.preventDefault();
        add([...e.dataTransfer.files]);
      });
      return form;
    },
    clear() {
      pendingFiles = Math.max(0, pendingFiles - files.length);
      files = [];
      draw();
    },
  };
}

/** Image attachments need the operator token, so they are fetched once and shown from blob URLs. */
const blobUrls = new Map();
/** Blob URLs already fetched, so a redraw can set `src` synchronously and look identical. */
const readyUrls = new Map();
async function attachmentUrl(a) {
  if (!blobUrls.has(a.id)) {
    blobUrls.set(
      a.id,
      fetch(`/api/attachments/${a.id}/content`, { headers: { authorization: `Bearer ${localStorage.getItem(TOKEN_KEY) ?? ""}` } }).then(async (res) => {
        if (!res.ok) throw new Error(`attachment ${a.id}: ${res.status}`);
        const url = URL.createObjectURL(await res.blob());
        readyUrls.set(a.id, url);
        return url;
      }),
    );
  }
  return blobUrls.get(a.id);
}

function attachmentsPanel(attachments) {
  return h(
    "div",
    { class: "panel attachments" },
    attachments.map((a) => {
      const img = isImage(a.mime) ? h("img", { alt: a.name, src: readyUrls.get(a.id) }) : h("span", { class: "attach-icon" }, (a.name.split(".").pop() || "file").slice(0, 4).toUpperCase());
      if (isImage(a.mime) && !readyUrls.has(a.id)) attachmentUrl(a).then((url) => (img.src = url), () => img.replaceWith(h("span", { class: "attach-icon" }, "?")));
      const open = async (e) => {
        e.preventDefault();
        const url = await attachmentUrl(a);
        const link = h("a", { href: url, download: isImage(a.mime) ? null : a.name, target: "_blank", rel: "noopener" });
        link.click();
      };
      return h(
        "a",
        { class: "attachment", href: "#", onclick: open, title: `${a.name}\n${a.path}` },
        img,
        h("span", { class: "attach-name" }, a.name),
        h("span", { class: "attach-meta" }, `${size(a.size)} · ${ago(a.createdAt)}`),
      );
    }),
  );
}

const NEEDS = { decision: "needs your decision", human: "needs you" };
function stateLabel(task, wait) {
  if (task.state !== "waiting" || !wait) return task.state;
  return NEEDS[wait.kind] ?? { time: "waiting for a time", task: `waiting for task ${wait.forTask}`, children: "waiting for children" }[wait.kind];
}
function badge(task, wait) {
  const needs = task.state === "waiting" && wait && wait.kind in NEEDS;
  return h("span", { class: `badge ${needs ? "needs" : task.state}` }, stateLabel(task, wait));
}
const ago = (iso) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};

// ---------------------------------------------------------------- views

let meta = null;
async function getMeta() {
  return (meta ??= await api("GET", "/api/meta"));
}

const STAGES = [
  ["backlog", "Backlog"],
  ["in_progress", "In progress"],
  ["review", "Review"],
  ["testing", "Testing"],
  ["done", "Done"],
];
const STAGE_NAME = Object.fromEntries(STAGES);

/**
 * Moves a card. Sending a finished task back to In progress reopens it, so the agent needs a note;
 * moving to Testing starts a QA agent, which may get one. Returns false when the human cancels.
 */
async function moveTask(task, stage) {
  let note;
  if (stage === "in_progress" && task.state === "done") {
    note = prompt(`What should the agent change on #${task.id}? (sent as instructions when it starts again)`);
    if (!note?.trim()) return false;
  } else if (stage === "testing") {
    note = prompt(`Anything the QA agent should check on #${task.id}? (optional)`, "");
    if (note === null) return false;
  }
  try {
    await api("POST", `/api/tasks/${task.id}/stage`, { stage, note: note || undefined });
  } catch (err) {
    alert(err.message);
    return false;
  }
  return true;
}

let dragging = null;
async function boardView() {
  const { tasks } = await api("GET", "/api/tasks");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const needs = tasks.filter((t) => t.state === "waiting" && t.wait && t.wait.kind in NEEDS);
  const cards = tasks.filter((t) => t.parentId === null);
  const column = ([stage, name]) => {
    const list = cards.filter((t) => t.stage === stage).sort((a, b) => (stage === "done" ? b.updatedAt.localeCompare(a.updatedAt) : a.id - b.id));
    const shown = stage === "done" ? list.slice(0, 30) : list;
    const col = h(
      "section",
      {
        class: "column",
        ondragover: (e) => {
          if (!dragging || dragging.stage === stage) return;
          e.preventDefault();
          col.classList.add("over");
        },
        ondragleave: () => col.classList.remove("over"),
        ondrop: async (e) => {
          e.preventDefault();
          col.classList.remove("over");
          const task = dragging;
          dragging = null;
          if (task && task.stage !== stage && (await moveTask(task, stage))) render();
        },
      },
      h("h2", null, `${name} · ${list.length}`),
      h("div", { class: "column-cards" }, shown.map((t) => card(t, byId))),
      !shown.length && h("div", { class: "column-empty" }, stage === "backlog" ? "New tasks wait here until you drag them to In progress." : "—"),
    );
    return col;
  };
  const layout = boardLayout();
  const layoutButton = (value, label, title) =>
    h(
      "button",
      {
        type: "button",
        class: `layout-option${layout === value ? " active" : ""}`,
        title,
        "aria-pressed": String(layout === value),
        onclick: () => {
          localStorage.setItem(LAYOUT_KEY, value);
          render();
        },
      },
      label,
    );
  return h(
    "div",
    null,
    needs.length > 0 && [h("h2", null, `Needs you · ${needs.length}`), h("div", { class: "panel" }, needs.map((t) => taskRow(t, t.wait)))],
    h(
      "div",
      { class: "board-bar" },
      h("span", { class: "board-bar-label" }, "Layout"),
      h("div", { class: "layout-toggle", role: "group" }, layoutButton("columns", "Horizontal", "Stages side by side as columns"), layoutButton("rows", "Vertical", "Stages stacked as rows")),
    ),
    h("div", { class: `board ${layout}` }, STAGES.map(column)),
  );
}

// The board's layout is a per-browser preference: "columns" lays stages out left to right,
// "rows" stacks them top to bottom with the cards wrapping inside each stage.
const LAYOUT_KEY = "tjorch.boardLayout";
function boardLayout() {
  return localStorage.getItem(LAYOUT_KEY) === "rows" ? "rows" : "columns";
}

// Sidebar: the open top-level tasks, the ones needing a human first, so any page is one click from them.
async function sideTasks(route) {
  const { tasks } = await api("GET", "/api/tasks");
  const rank = (t) => (t.state === "waiting" && t.wait && t.wait.kind in NEEDS ? 0 : t.state === "running" ? 1 : 2);
  const open = tasks.filter((t) => t.parentId === null && t.state !== "done").sort((a, b) => rank(a) - rank(b) || b.id - a.id);
  const current = /^\/task\/(\d+)$/.exec(route)?.[1];
  return h(
    "div",
    null,
    h("h2", null, `Open tasks · ${open.length}`),
    open.length === 0 && h("div", { class: "side-empty" }, "Nothing open."),
    open.slice(0, 40).map((t) =>
      h(
        "a",
        { class: `side-task${String(t.id) === current ? " active" : ""}`, href: `#/task/${t.id}`, title: `${t.title} — ${stateLabel(t, t.wait)}` },
        h("span", { class: `dot ${rank(t) === 0 ? "needs" : t.state}` }),
        h("span", { class: "id" }, `#${t.id}`),
        h("span", { class: "side-title" }, t.title),
      ),
    ),
  );
}

async function renderSidebar(route, keepForms) {
  const box = document.getElementById("side-tasks");
  let view;
  try {
    view = await sideTasks(route);
  } catch {
    return; // the main view shows the error (or the token form)
  }
  if (keepForms && box.firstChild && box.firstChild.isEqualNode(view)) return;
  box.replaceChildren(view);
}

function card(task, byId) {
  const qa = task.qaTaskId ? byId.get(task.qaTaskId) : null;
  const open = [...byId.values()].filter((c) => c.parentId === task.id && c.state !== "done" && c.id !== task.qaTaskId).length;
  const sub = task.state === "waiting" && task.wait ? (task.wait.question ?? task.wait.reason) : task.state === "done" ? task.result : null;
  return h(
    "a",
    {
      class: "card",
      href: `#/task/${task.id}`,
      draggable: "true",
      ondragstart: (e) => {
        dragging = task;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(task.id));
      },
      ondragend: () => (dragging = null),
    },
    h("div", { class: "card-top" }, h("span", { class: "id" }, `#${task.id}`), task.state !== "done" && !(task.stage === "backlog" && task.state === "queued") && badge(task, task.wait)),
    h("div", { class: "card-title" }, task.title),
    sub && h("div", { class: "card-sub" }, sub),
    h(
      "div",
      { class: "card-foot" },
      h("span", null, task.agent),
      open > 0 && h("span", null, `${open} subtask${open === 1 ? "" : "s"} open`),
      qa && task.stage === "testing" && h("span", { class: qa.state === "waiting" ? "qa-bad" : "" }, `QA #${qa.id} ${stateLabel(qa, qa.wait)}`),
      h("span", null, ago(task.updatedAt)),
    ),
  );
}

async function tasksView() {
  const { tasks } = await api("GET", "/api/tasks");
  const groups = [
    ["Needs you", tasks.filter((t) => t.state === "waiting" && t.wait && t.wait.kind in NEEDS)],
    ["Running", tasks.filter((t) => t.state === "running")],
    ["Queued", tasks.filter((t) => t.state === "queued")],
    ["Waiting", tasks.filter((t) => t.state === "waiting" && !(t.wait && t.wait.kind in NEEDS))],
    ["Done", tasks.filter((t) => t.state === "done").slice(0, 30)],
  ].filter(([, list]) => list.length);
  if (!groups.length) {
    return h("div", { class: "panel empty" }, "No tasks yet. ", h("a", { href: "#/new" }, "Create the first one"), ".");
  }
  return h(
    "div",
    null,
    groups.map(([title, list]) => [
      h("h2", null, `${title} · ${list.length}`),
      h("div", { class: "panel" }, list.map((t) => taskRow(t, t.wait))),
    ]),
  );
}

function taskRow(task, wait) {
  const sub = task.state === "waiting" && wait ? (wait.question ?? wait.reason) : task.state === "done" ? task.result : ago(task.updatedAt);
  return h("a", { class: "row", href: `#/task/${task.id}` }, h("span", { class: "id" }, `#${task.id}`), h("span", { class: "title" }, task.title), h("span", { class: "sub" }, sub ?? ""), badge(task, wait));
}

async function taskView(id) {
  const { task, wait, turns, children, attachments } = await api("GET", `/api/tasks/${id}`);
  const act = (path, body) => async () => {
    await api("POST", `/api/tasks/${id}/${path}`, body ?? {});
    render();
  };
  // Every text the human sends can carry files: they are uploaded first, so the same turn sees both.
  const textForm = (placeholder, label, send) => {
    const input = h("textarea", { placeholder, required: true, rows: 2 });
    const files = attachBox(input);
    const error = h("div", { class: "error" });
    const button = h("button", { class: "primary" }, label);
    const form = h(
      "form",
      {
        class: "send",
        onsubmit: async (e) => {
          e.preventDefault();
          button.disabled = true;
          try {
            await uploadAll(id, files.files());
            files.clear();
            await send(input.value);
            render();
          } catch (err) {
            error.textContent = err.message;
            button.disabled = false;
          }
        },
      },
      h("div", { class: "inline" }, input, button),
      files.el,
      error,
    );
    // Enter sends, Shift+Enter is a new line — like the one-line field this used to be.
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) (e.preventDefault(), form.requestSubmit());
    });
    return files.dropOn(form);
  };

  let needs = null;
  if (task.state === "waiting" && wait?.kind === "decision") {
    const answer = (value) => api("POST", `/api/tasks/${id}/answer`, { waitId: wait.id, answer: value });
    needs = h(
      "div",
      { class: "needs-box" },
      h("strong", null, "The agent needs a decision"),
      md(outline(wait.question)),
      wait.options && h("div", { class: "options" }, wait.options.map((o) => h("button", { onclick: async () => (await answer(o), render()) }, o))),
      textForm(wait.options ? "Or answer in your own words" : "Your answer", "Answer", answer),
    );
  } else if (task.state === "waiting" && wait?.kind === "human") {
    needs = h(
      "div",
      { class: "needs-box" },
      h("strong", null, "This task is waiting for you"),
      md(outline(wait.reason)),
      textForm("Tell the agent what to do next", "Send and resume", (text) => api("POST", `/api/tasks/${id}/message`, { text })),
    );
  } else if (task.state === "waiting" && wait) {
    needs = h("div", { class: "panel box" }, h("strong", null, stateLabel(task, wait), wait.wakeAt ? ` (until ${new Date(wait.wakeAt).toLocaleString()})` : ""), md(outline(wait.reason)));
  }

  return h(
    "div",
    null,
    h("h1", null, `#${task.id} ${task.title}`),
    h(
      "div",
      { class: "stages" },
      STAGES.map(([stage, name]) =>
        h("button", { class: stage === task.stage ? "primary" : "", disabled: stage === task.stage, onclick: async () => (await moveTask(task, stage)) && render() }, name),
      ),
    ),
    task.qaTaskId && h("div", { class: "meta" }, h("a", { href: `#/task/${task.qaTaskId}` }, `QA task #${task.qaTaskId}`)),
    h("div", { class: "meta" }, badge(task, wait), h("span", null, `agent ${task.agent}`), h("span", null, task.workspace), task.parentId && h("a", { href: `#/task/${task.parentId}` }, `child of #${task.parentId}`), h("span", null, `updated ${ago(task.updatedAt)}`)),
    needs,
    task.result && h("div", { class: "panel box" }, h("strong", null, "Result"), md(task.result)),
    h(
      "div",
      { class: "actions" },
      task.state === "running" && h("button", { class: "danger", onclick: act("stop") }, "Stop turn"),
      task.state === "queued" && h("button", { onclick: act("stop") }, "Take out of the queue"),
      task.state === "waiting" && wait && !(wait.kind in NEEDS) && h("button", { onclick: act("resume") }, "Resume now"),
    ),
    task.state !== "done" && !(task.state === "waiting" && wait?.kind === "human") && textForm("Send a message to the agent (delivered in its next turn)", "Send", (text) => api("POST", `/api/tasks/${id}/message`, { text })),
    task.state === "done" && textForm("Continue this task with new instructions", "Reopen", (instructions) => api("POST", `/api/tasks/${id}/reopen`, { instructions })),
    h("h2", null, "Goal"),
    h("div", { class: "panel box" }, md(task.goal)),
    attachments.length > 0 && [h("h2", null, `Attachments · ${attachments.length}`), attachmentsPanel(attachments)],
    task.handover && [h("h2", null, "Handover"), h("div", { class: "panel box" }, md(task.handover))],
    children.length > 0 && [h("h2", null, `Children · ${children.length}`), h("div", { class: "panel" }, children.map((c) => taskRow(c, null)))],
    turns.length > 0 && [h("h2", null, `Turns · ${turns.length}`), h("div", { class: "panel" }, [...turns].reverse().map((t, i) => turnBlock(t, i === 0)))],
  );
}

const openTurns = new Set();
/** Turn output by turn id. A finished turn's log never changes, so it is fetched once. */
const turnLogs = new Map();
/** "md" (formatted) or "raw" per turn; formatted is the default. */
const turnModes = new Map();
/** Scroll offset of each open log, carried across the background refresh. */
const logScroll = new Map();

function turnBlock(turn, latest) {
  const running = turn.endedAt === null;
  const body = h("div", { class: "log", "data-turn": turn.id });
  body.addEventListener("scroll", () => logScroll.set(turn.id, { top: body.scrollTop, atBottom: body.scrollTop + body.clientHeight >= body.scrollHeight - 8 }));
  const mode = () => turnModes.get(turn.id) ?? "md";
  const toggle = h("button", { type: "button", class: "log-mode", onclick: (e) => (e.preventDefault(), turnModes.set(turn.id, mode() === "md" ? "raw" : "md"), draw()) });
  const draw = () => {
    const text = turnLogs.get(turn.id);
    toggle.textContent = mode() === "md" ? "Raw" : "Formatted";
    body.classList.toggle("raw", mode() === "raw");
    if (text === undefined) return body.replaceChildren(h("span", { class: "muted" }, "Loading…"));
    if (!text) return body.replaceChildren(h("span", { class: "muted" }, running ? "No output yet." : "(no output)"));
    body.replaceChildren(mode() === "raw" ? h("pre", null, text) : md(text));
  };
  const restoreScroll = () => {
    const s = logScroll.get(turn.id);
    if (!s || s.atBottom) body.scrollTop = body.scrollHeight;
    else body.scrollTop = s.top;
  };
  const load = async () => {
    if (turnLogs.has(turn.id) && !running) return;
    const text = (await api("GET", `/api/turns/${turn.id}/log`)) ?? "";
    if (turnLogs.get(turn.id) === text) return; // unchanged: leave the DOM alone, no flicker
    const s = logScroll.get(turn.id);
    turnLogs.set(turn.id, text);
    // Re-find the live element: a refresh may have swapped this block for a newer one.
    draw();
    if (!s || s.atBottom) body.scrollTop = body.scrollHeight;
    const live = document.querySelector(`.log[data-turn="${turn.id}"]`);
    if (live && live !== body) live.dispatchEvent(new CustomEvent("tjorch:log"));
  };
  body.addEventListener("tjorch:log", () => (draw(), restoreScroll()));
  const open = openTurns.has(turn.id) || (latest && running && !openTurns.has(-turn.id));
  const details = h(
    "details",
    {
      class: "turn",
      open,
      ontoggle: (e) => {
        if (e.target.open) (openTurns.add(turn.id), openTurns.delete(-turn.id), load(), requestAnimationFrame(restoreScroll));
        else (openTurns.delete(turn.id), openTurns.add(-turn.id));
      },
    },
    h(
      "summary",
      null,
      h("span", { class: "id" }, `turn ${turn.seq}`),
      h("span", { class: "grow" }, turn.reminder ? "reminder: choose a next action" : "", turn.diagnostic ?? ""),
      turn.disposition && h("span", { class: "badge" }, `→ ${turn.disposition.kind}`),
      h("span", { class: `badge ${running ? "running" : turn.exit === "ok" ? "done" : "failed"}` }, running ? "running" : turn.exit),
      toggle,
    ),
    body,
  );
  draw();
  if (open) load();
  return details;
}

async function newTaskView() {
  const { agents, defaultAgent } = await getMeta();
  const goal = h("textarea", { required: true, placeholder: "What should the agent achieve? Be specific about what done looks like." });
  const workspace = h("input", { required: true, placeholder: "/path/to/the/project", value: localStorage.getItem("tjorch.workspace") ?? "" });
  const agent = h("select", null, agents.map((a) => h("option", { value: a, selected: a === defaultAgent }, a)));
  const title = h("input", { placeholder: "Optional — defaults to the first line of the goal" });
  const start = h("input", { type: "checkbox" });
  const files = attachBox(goal);
  const error = h("div", { class: "error" });
  const button = h("button", { class: "primary" }, "Create task");
  const form = h(
    "form",
    {
      class: "panel box",
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        try {
          // With files the task waits in Backlog until they are uploaded, so its first turn sees them.
          const picked = files.files();
          const { task } = await api("POST", "/api/tasks", { goal: goal.value, workspace: workspace.value, agent: agent.value, title: title.value || undefined, stage: start.checked && !picked.length ? "in_progress" : "backlog" });
          localStorage.setItem("tjorch.workspace", workspace.value);
          try {
            await uploadAll(task.id, picked);
            if (start.checked && picked.length) await api("POST", `/api/tasks/${task.id}/stage`, { stage: "in_progress" });
          } finally {
            files.clear();
            location.hash = `#/task/${task.id}`;
          }
        } catch (err) {
          alert(err.message);
          error.textContent = err.message;
          button.disabled = false;
        }
      },
    },
    h("h1", null, "New task"),
    h("label", null, "Goal"),
    goal,
    h("label", null, "Attachments (screenshots, logs — the agent opens them)"),
    files.el,
    h("label", null, "Workspace (directory the agent works in)"),
    workspace,
    h("label", null, "Agent"),
    agent,
    h("label", null, "Title"),
    title,
    h("label", { class: "check" }, start, " Start now (skip Backlog)"),
    error,
    h("div", { class: "actions" }, button, h("a", { class: "button", href: "#/" }, "Cancel")),
  );
  return files.dropOn(form);
}

async function automationsView() {
  const [{ automations }, { agents, defaultAgent }] = await Promise.all([api("GET", "/api/automations"), getMeta()]);
  const act = (id, path) => async () => {
    await api("POST", `/api/automations/${id}/${path}`, {});
    render();
  };
  const goal = h("textarea", { required: true, placeholder: "What should the agent do each time?" });
  const schedule = h("input", { required: true, placeholder: "0 7 * * 1-5   (minute hour day month weekday)" });
  const workspace = h("input", { required: true, placeholder: "/path/to/the/project", value: localStorage.getItem("tjorch.workspace") ?? "" });
  const agent = h("select", null, agents.map((a) => h("option", { value: a, selected: a === defaultAgent }, a)));
  const error = h("div", { class: "error" });
  return h(
    "div",
    null,
    h("h1", null, "Automations"),
    h("div", { class: "meta" }, "A schedule that creates ordinary tasks."),
    automations.length
      ? h(
          "div",
          { class: "panel" },
          automations.map((a) =>
            h(
              "div",
              { class: "row" },
              h("span", { class: "id" }, `#${a.id}`),
              h("span", { class: "title" }, a.title),
              h("span", { class: "sub" }, a.schedule),
              h("span", { class: `badge ${a.enabled ? "done" : ""}` }, a.enabled ? "on" : "off"),
              h("button", { onclick: act(a.id, "run") }, "Run now"),
              h("button", { onclick: act(a.id, a.enabled ? "disable" : "enable") }, a.enabled ? "Disable" : "Enable"),
              h("button", { class: "danger", onclick: act(a.id, "remove") }, "Remove"),
            ),
          ),
        )
      : h("div", { class: "panel empty" }, "No automations yet."),
    h("h2", null, "New automation"),
    h(
      "form",
      {
        class: "panel box",
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            await api("POST", "/api/automations", { goal: goal.value, schedule: schedule.value, workspace: workspace.value, agent: agent.value });
            render();
          } catch (err) {
            error.textContent = err.message;
          }
        },
      },
      h("label", null, "Goal"),
      goal,
      h("label", null, "Schedule (cron, server local time)"),
      schedule,
      h("label", null, "Workspace"),
      workspace,
      h("label", null, "Agent"),
      agent,
      error,
      h("div", { class: "actions" }, h("button", { class: "primary" }, "Create automation")),
    ),
  );
}

function tokenView() {
  const input = h("input", { placeholder: "operator token", autofocus: true });
  return h(
    "form",
    {
      class: "panel box",
      onsubmit: (e) => {
        e.preventDefault();
        localStorage.setItem(TOKEN_KEY, input.value.trim());
        render();
      },
    },
    h("h1", null, "Connect"),
    h("p", null, "Open the link printed by ", h("code", null, "tjorch open"), ", or paste the operator token from the file ", h("code", null, "operator-token"), " in the tjorch data directory."),
    input,
    h("div", { class: "actions" }, h("button", { class: "primary" }, "Connect")),
  );
}

// ---------------------------------------------------------------- router

let renderSeq = 0;
async function render({ keepForms = false } = {}) {
  const seq = ++renderSeq;
  const route = location.hash.replace(/^#/, "") || "/";
  // A background refresh must not wipe what the user is typing.
  if (keepForms && app.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
  if (keepForms && (dragging || pendingFiles > 0)) return;
  // Don't yank text out from under someone selecting it to copy.
  const selection = window.getSelection();
  if (keepForms && selection && !selection.isCollapsed && app.contains(selection.anchorNode)) return;
  if (!keepForms) pendingFiles = 0;
  const section = route.startsWith("/automations") ? "automations" : route === "/list" ? "list" : route === "/" ? "board" : null;
  for (const link of document.querySelectorAll("[data-nav]")) link.classList.toggle("active", link.dataset.nav === section);
  app.classList.toggle("wide", route === "/");
  renderSidebar(route, keepForms);
  let view;
  try {
    const task = /^\/task\/(\d+)$/.exec(route);
    if (task) view = await taskView(Number(task[1]));
    else if (route === "/new") view = keepForms ? null : await newTaskView();
    else if (route === "/automations") view = await automationsView();
    else if (route === "/list") view = await tasksView();
    else view = await boardView();
  } catch (err) {
    view = err.unauthorized ? tokenView() : h("div", { class: "panel box error" }, err.message);
  }
  if (seq !== renderSeq || view === null) return;
  // The poll redraws every 3 s. When nothing visible changed, keep the old nodes, so text
  // doesn't flash, selections survive, and scroll positions stay where the reader left them.
  if (keepForms && app.firstChild && app.firstChild.isEqualNode(view)) return;
  const scroll = window.scrollY;
  app.replaceChildren(view);
  for (const log of app.querySelectorAll(".log[data-turn]")) {
    const s = logScroll.get(Number(log.dataset.turn));
    log.scrollTop = !s || s.atBottom ? log.scrollHeight : s.top;
  }
  window.scrollTo(0, scroll);
}

window.addEventListener("hashchange", () => (window.scrollTo(0, 0), render()));
setInterval(() => document.visibilityState === "visible" && render({ keepForms: true }), 3000);
render();
