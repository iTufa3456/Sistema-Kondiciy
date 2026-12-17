import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, BookOpen, Check, FileText, LoaderCircle, Search, Sparkles, Upload, X } from "lucide-react";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import type { Worker as OcrWorker } from "tesseract.js";

GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();

type Passage = { id: string; page: number; text: string };
type SearchHit = Passage & { score: number };
type IndexedPassage = Passage & { normalizedText: string };
type SearchIndex = { passages: IndexedPassage[]; documentsByTerm: Map<string, Set<number>> };
type ProcessingState = { label: string; progress: number } | null;

const stopWords = new Set("а без более бы был была были быть в вам вас весь во вот все всего вы где да даже для до его ее если есть еще же за здесь и из или им их к как ко когда кто ли либо мне много мой мы на над наш не него нее нет ни но о об один она они оно от по под при с со так такой там те тем то того тоже той только том ты у уже хотя чего чем что чтобы эта эти это я the and for from with that this what when where how why are was were have has into your book page chapter about which who whom all any some not of in on to is be as by an.".split(/\s+/));

function tokens(value: string) {
  return value.toLocaleLowerCase("ru-RU").replace(/ё/g, "е").match(/[a-zа-я0-9]{2,}/g)?.filter((word) => !stopWords.has(word)) ?? [];
}

function splitIntoPassages(text: string, page: number): Passage[] {
  const sentences = text.replace(/\u00ad/g, "").split(/(?<=[.!?])\s+|\n+/u).map((part) => part.trim()).filter(Boolean);
  const result: Passage[] = [];
  let current = "";

  for (const sentence of sentences) {
    if (current && current.length + sentence.length > 560) {
      result.push({ id: `${page}-${result.length}`, page, text: current.trim() });
      current = "";
    }
    current += `${current ? " " : ""}${sentence}`;
  }
  if (current.trim()) result.push({ id: `${page}-${result.length}`, page, text: current.trim() });
  return result;
}

function buildSearchIndex(passages: Passage[]): SearchIndex {
  const documentsByTerm = new Map<string, Set<number>>();
  const indexedPassages = passages.map((passage, index) => {
    const words = new Set(tokens(passage.text));
    for (const word of words) {
      const keys = [`=${word}`];
      if (word.length >= 5) keys.push(`~${word.slice(0, 5)}`);
      for (const key of keys) {
        const documents = documentsByTerm.get(key) ?? new Set<number>();
        documents.add(index);
        documentsByTerm.set(key, documents);
      }
    }
    return {
      ...passage,
      normalizedText: passage.text.toLocaleLowerCase("ru-RU").replace(/ё/g, "е"),
    };
  });
  return { passages: indexedPassages, documentsByTerm };
}

function rankPassages(query: string, index: SearchIndex): SearchHit[] {
  const queryTerms = [...new Set(tokens(query))];
  const { passages, documentsByTerm } = index;
  if (!queryTerms.length || !passages.length) return [];

  const scores = new Map<number, { score: number; matched: number }>();
  for (const term of queryTerms) {
    const key = term.length >= 5 ? `~${term.slice(0, 5)}` : `=${term}`;
    const documents = documentsByTerm.get(key);
    if (!documents?.size) continue;
    const termScore = Math.log(1 + passages.length / (1 + documents.size));
    for (const documentIndex of documents) {
      const current = scores.get(documentIndex) ?? { score: 0, matched: 0 };
      current.score += termScore;
      current.matched += 1;
      scores.set(documentIndex, current);
    }
  }

  const normalizedQuery = query.toLocaleLowerCase("ru-RU").replace(/ё/g, "е").trim();
  return [...scores].map(([documentIndex, result]) => {
    const passage = passages[documentIndex];
    const score = result.score * (0.65 + 0.35 * (result.matched / queryTerms.length));
    return { ...passage, score: score + (passage.normalizedText.includes(normalizedQuery) ? 2 : 0) };
  }).sort((a, b) => b.score - a.score).slice(0, 10);
}

async function extractPageText(page: Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>['promise']>['getPage']>>) {
  const content = await page.getTextContent();
  let text = "";
  for (const item of content.items) {
    if ("str" in item) text += `${item.str}${item.hasEOL ? "\n" : " "}`;
  }
  return text.replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n").trim();
}

export default function App() {
  const [passages, setPassages] = useState<Passage[]>([]);
  const [fileName, setFileName] = useState("scan.pdf");
  const [pageCount, setPageCount] = useState(0);
  const [question, setQuestion] = useState("");
  const [submittedQuestion, setSubmittedQuestion] = useState("");
  const [processing, setProcessing] = useState<ProcessingState>(null);
  const [error, setError] = useState("");
  const [ocrPages, setOcrPages] = useState(0);
  const [selectedHit, setSelectedHit] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);

  async function processPdf(file: File) {
    if (busyRef.current) return;
    busyRef.current = true;
    setError("");
    setPassages([]);
    setSubmittedQuestion("");
    setFileName(file.name);
    setProcessing({ label: "Открываю учебник", progress: 0 });
    let ocrWorker: OcrWorker | null = null;
    let scannedPages = 0;

    try {
      const pdf = await getDocument({ data: await file.arrayBuffer() }).promise;
      setPageCount(pdf.numPages);
      const extracted: Passage[] = [];

      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        setProcessing({ label: `Читаю страницу ${pageNumber} из ${pdf.numPages}`, progress: Math.round(((pageNumber - 1) / pdf.numPages) * 100) });
        const page = await pdf.getPage(pageNumber);
        let text = await extractPageText(page);

        if (text.replace(/\s/g, "").length < 25) {
          if (!ocrWorker) {
            setProcessing({ label: "Загружаю распознавание русского текста", progress: Math.round(((pageNumber - 1) / pdf.numPages) * 100) });
            const { createWorker } = await import("tesseract.js");
            ocrWorker = await createWorker("rus+eng", 1, {
              logger: (event) => {
                if (event.status === "recognizing text") {
                  setProcessing({ label: `Распознаю страницу ${pageNumber} из ${pdf.numPages}`, progress: Math.round(((pageNumber - 1 + event.progress) / pdf.numPages) * 100) });
                }
              },
            });
          }
          const viewport = page.getViewport({ scale: 1.6 });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Не удалось подготовить страницу для распознавания.");
          await page.render({ canvas, canvasContext: context, viewport }).promise;
          text = (await ocrWorker.recognize(canvas)).data.text;
          scannedPages += 1;
          canvas.width = 0;
          canvas.height = 0;
        }

        extracted.push(...splitIntoPassages(text, pageNumber));
      }

      if (!extracted.length) throw new Error("Не удалось извлечь текст. Проверьте PDF или выберите другой файл.");
      setPassages(extracted);
      setOcrPages(scannedPages);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Не удалось обработать книгу.");
    } finally {
      await ocrWorker?.terminate();
      setProcessing(null);
      busyRef.current = false;
    }
  }

  useEffect(() => {
    void fetch(`${import.meta.env.BASE_URL}scan.pdf`).then(async (response) => {
      if (response.ok) await processPdf(new File([await response.blob()], "scan.pdf", { type: "application/pdf" }));
    }).catch(() => undefined);
  }, []);

  const searchIndex = useMemo(() => buildSearchIndex(passages), [passages]);
  const hits = useMemo(() => submittedQuestion ? rankPassages(submittedQuestion, searchIndex) : [], [submittedQuestion, searchIndex]);

  function ask(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (question.trim() && passages.length) {
      setSubmittedQuestion(question.trim());
      setSelectedHit(null);
    }
  }

  function highlight(text: string, query: string) {
    const terms = [...new Set(tokens(query))].sort((a, b) => b.length - a.length);
    if (!terms.length) return text;
    const expression = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
    return text.split(expression).map((part, index) => terms.some((term) => part.toLocaleLowerCase("ru-RU") === term) ? <mark key={index}>{part}</mark> : part);
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Главная">
          <span className="brand-mark"><BookOpen size={19} strokeWidth={1.8} /></span>
          <span>ПОЛЕ <b>ЗНАНИЙ</b></span>
        </a>
        <div className="topbar-note"><span className="online-dot" /> Локальная библиотека</div>
      </header>

      <div className="workspace" id="top">
        <aside className="sidebar">
          <div className="eyebrow">ВАША КНИГА</div>
          <button className="book-card" onClick={() => inputRef.current?.click()} title="Выбрать другой PDF">
            <span className="book-cover"><BookOpen size={26} strokeWidth={1.4} /><span>УЧЕБНЫЙ<br />МАТЕРИАЛ</span></span>
            <span className="book-meta"><strong>{fileName}</strong><small>{pageCount ? `${pageCount} страниц` : "PDF-документ"}</small></span>
            <ArrowUpRight className="book-open-icon" size={17} />
          </button>
          <input ref={inputRef} className="visually-hidden" type="file" accept="application/pdf,.pdf" onChange={(event) => { const file = event.target.files?.[0]; if (file) void processPdf(file); event.target.value = ""; }} />

          <div className="section-label">ИНДЕКС КНИГИ</div>
          <div className="index-status">
            {processing ? <LoaderCircle className="spin" size={16} /> : passages.length ? <Check size={16} /> : <FileText size={16} />}
            <span>{processing ? processing.label : passages.length ? "Текст готов к поиску" : "Подготовка текста"}</span>
          </div>
          {processing && <div className="progress-track"><span style={{ width: `${processing.progress}%` }} /></div>}
          <div className="index-facts">
            <div><span>Страниц</span><strong>{pageCount || "—"}</strong></div>
            <div><span>Фрагментов</span><strong>{passages.length || "—"}</strong></div>
            <div><span>Распознано OCR</span><strong>{ocrPages || "—"}</strong></div>
          </div>

          <button className="upload-link" onClick={() => inputRef.current?.click()}>
            <Upload size={15} /> Загрузить другую книгу
          </button>

          <div className="sidebar-foot">
            <span className="privacy-icon"><Check size={13} /></span>
            <span>Книга обрабатывается<br />в этом браузере</span>
          </div>
        </aside>

        <section className="main-panel">
          <div className="content-column">
            <div className="hero-kicker"><span /> ВОПРОСЫ ПО УЧЕБНИКУ</div>
            <h1>Найдите ответ<br />в своей книге<span>.</span></h1>
            <p className="intro">Спросите о понятии, главе или факте. Каждый ответ будет подкреплён цитатой и номером страницы.</p>

            <form className="search-form" onSubmit={ask}>
              <Search size={20} className="search-icon" />
              <input value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Например: что говорится о главной теме?" aria-label="Ваш вопрос по книге" disabled={!passages.length || Boolean(processing)} />
              {question && <button className="clear-button" type="button" title="Очистить вопрос" onClick={() => setQuestion("")}><X size={16} /></button>}
              <button className="ask-button" type="submit" disabled={!question.trim() || !passages.length || Boolean(processing)}>Найти ответ <ArrowDownToLine size={16} /></button>
            </form>
            <div className="form-caption"><span><Sparkles size={13} /> Ответы только по содержимому книги</span><span>Enter ↵</span></div>

            {error && <div className="error-banner" role="alert">{error}</div>}

            {processing && <div className="loading-line"><LoaderCircle className="spin" size={17} /> {processing.label} <span>{processing.progress}%</span></div>}

            {!submittedQuestion && !processing && (
              <div className="welcome-note">
                <div className="welcome-rule" />
                <p>{passages.length ? "Книга проиндексирована. Введите вопрос, чтобы найти подтверждение в тексте." : "Готовлю книгу к поиску. Это может занять несколько минут, если страницы нужно распознать."}</p>
              </div>
            )}

            {submittedQuestion && (
              <section className="answer-section" aria-live="polite">
                <div className="answer-heading"><span>НАЙДЕНО В КНИГЕ</span><span>{hits.length ? `${hits.length} ${hits.length === 1 ? "ФРАГМЕНТ" : "ФРАГМЕНТА"}` : "НЕТ СОВПАДЕНИЙ"}</span></div>
                <h2>{hits.length ? "Вот что удалось найти" : "Подтверждения не нашлось"}</h2>
                {!hits.length ? (
                  <div className="no-results"><p>В тексте книги нет фрагмента, который достаточно точно отвечает на этот вопрос.</p><span>Попробуйте переформулировать вопрос или использовать ключевые слова из учебника.</span></div>
                ) : (
                  <>
                    <p className="answer-lead">Ниже — наиболее подходящие места из учебника. Проверьте цитату в контексте страницы.</p>
                    <div className="passage-list">
                      {hits.map((hit, index) => (
                        <article className={`passage ${selectedHit === hit.id ? "passage-selected" : ""}`} key={hit.id}>
                          <div className="passage-top"><span className="result-number">{String(index + 1).padStart(2, "0")}</span><button className="page-link" onClick={() => setSelectedHit(selectedHit === hit.id ? null : hit.id)}><FileText size={14} /> Страница {hit.page} <ArrowUpRight size={13} /></button></div>
                          <p>{highlight(hit.text, submittedQuestion)}</p>
                          {selectedHit === hit.id && <div className="source-note">Источник: {fileName}, страница {hit.page}</div>}
                        </article>
                      ))}
                    </div>
                  </>
                )}
              </section>
            )}
          </div>
          <footer className="main-footer"><span>ПОИСК ПО ПЕРВОИСТОЧНИКУ</span><span>© ПОЛЕ ЗНАНИЙ</span></footer>
        </section>
      </div>
    </main>
  );
}