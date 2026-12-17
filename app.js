const pdfjs = window.pdfjsLib;
pdfjs.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

const form = document.querySelector("#search-form");
const queryInput = document.querySelector("#query");
const submitButton = document.querySelector("#submit");
const fileInput = document.querySelector("#book-file");
const bookName = document.querySelector("#book-name");
const bookMeta = document.querySelector("#book-meta");
const status = document.querySelector("#status");
const results = document.querySelector("#results");
let passages = [];
let busy = false;

function setStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle("error", isError);
}

function normalize(value) {
  return value.toLocaleLowerCase("ru-RU").replace(/ё/g, "е").trim();
}

function splitPassages(text, page) {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/u).map((part) => part.trim()).filter(Boolean);
  const chunks = [];
  let current = "";

  for (const sentence of sentences) {
    if (current && current.length + sentence.length > 560) {
      chunks.push({ page, text: current.trim() });
      current = "";
    }
    current += `${current ? " " : ""}${sentence}`;
  }
  if (current.trim()) chunks.push({ page, text: current.trim() });
  return chunks;
}

async function readPage(page) {
  const content = await page.getTextContent();
  return content.items.map((item) => "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "").join("")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n").trim();
}

async function loadBook(file) {
  if (busy) return;
  busy = true;
  passages = [];
  results.replaceChildren();
  queryInput.disabled = true;
  submitButton.disabled = true;
  bookName.textContent = file.name;
  setStatus("Открываю PDF…");
  let ocrWorker;

  try {
    if (!pdfjs) throw new Error("Не удалось загрузить PDF.js. Проверьте подключение к интернету и обновите страницу.");
    const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;

    for (let number = 1; number <= pdf.numPages; number += 1) {
      setStatus(`Читаю страницу ${number} из ${pdf.numPages}…`);
      const page = await pdf.getPage(number);
      let text = await readPage(page);

      if (text.replace(/\s/g, "").length < 25) {
        if (!window.Tesseract) throw new Error("Для распознавания сканов нужно подключение к интернету.");
        if (!ocrWorker) {
          ocrWorker = await window.Tesseract.createWorker("rus+eng", 1, {
            workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/worker.min.js",
            corePath: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5/tesseract-core-simd.wasm.js",
            langPath: "https://tessdata.projectnaptha.com/4.0.0",
          });
        }
        const viewport = page.getViewport({ scale: 1.5 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Не удалось подготовить страницу к распознаванию.");
        await page.render({ canvasContext: context, viewport }).promise;
        text = (await ocrWorker.recognize(canvas)).data.text;
        canvas.width = 0;
        canvas.height = 0;
      }

      passages.push(...splitPassages(text, number));
    }

    await pdf.destroy();
    if (!passages.length) throw new Error("В PDF не удалось найти текст.");
    bookMeta.textContent = `${pdf.numPages} страниц · ${passages.length} фрагментов`;
    queryInput.disabled = false;
    submitButton.disabled = false;
    queryInput.focus();
    setStatus("Книга готова к поиску.");
  } catch (error) {
    passages = [];
    bookMeta.textContent = "Выберите другой PDF или проверьте соединение";
    setStatus(error instanceof Error ? error.message : "Не удалось прочитать PDF.", true);
  } finally {
    await ocrWorker?.terminate();
    busy = false;
  }
}

function findMatches(query) {
  const terms = [...new Set(normalize(query).match(/[\p{L}\d]{2,}/gu) || [])];
  if (!terms.length) return [];
  const phrase = normalize(query);

  return passages.map((passage) => {
    const text = normalize(passage.text);
    const words = new Set(text.match(/[\p{L}\d]{2,}/gu) || []);
    const matched = terms.filter((term) => words.has(term));
    return { ...passage, matched, score: matched.length + (text.includes(phrase) ? terms.length : 0) };
  }).filter((passage) => passage.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char]);
}

function renderMatches(query) {
  const matches = findMatches(query);
  const heading = document.createElement("div");
  heading.className = "results-head";
  heading.innerHTML = `<span>НАЙДЕНО В КНИГЕ</span><span>${matches.length} ФРАГМЕНТОВ</span>`;
  const title = document.createElement("h2");
  title.textContent = matches.length ? "Подходящие места" : "Совпадений не найдено";
  results.replaceChildren(heading, title);

  if (!matches.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Попробуйте другие ключевые слова из книги.";
    results.append(empty);
    return;
  }

  const terms = [...new Set(normalize(query).match(/[\p{L}\d]{2,}/gu) || [])].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  for (const match of matches) {
    const article = document.createElement("article");
    article.className = "result";
    const top = document.createElement("div");
    top.className = "result-top";
    top.innerHTML = `<span>ЦИТАТА</span><span>СТРАНИЦА ${match.page}</span>`;
    const text = document.createElement("p");
    text.innerHTML = escapeHtml(match.text).replace(pattern, "<mark>$1</mark>");
    article.append(top, text);
    results.append(article);
  }
}

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  if (file) void loadBook(file);
  fileInput.value = "";
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (queryInput.value.trim() && passages.length) renderMatches(queryInput.value.trim());
});

if (location.protocol === "file:") {
  setStatus("Выберите PDF-файл, чтобы начать поиск.");
} else {
  fetch("./scan.pdf").then((response) => {
    if (!response.ok) throw new Error("Книга не найдена. Выберите PDF-файл.");
    return response.blob();
  }).then((blob) => loadBook(new File([blob], "scan.pdf", { type: "application/pdf" })))
    .catch((error) => setStatus(error.message, true));
}