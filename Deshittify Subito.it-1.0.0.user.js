// ==UserScript==
// @name         Deshittify Subito.it
// @version      1.0.0
// @description  Remove shit from Subito.it, add price filter
// @license      GPL-3.0
// @copyright    Copyright (c) 2027 ronny17
// @author       ronny17
// @match        https://www.subito.it/*
// @match        https://subito.it/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const HOST_ID = 'clean_interface_root';
  const ACTIVE_CLASS = 'clean_interface_active';
  const PREF_KEY = 'clean_interface:prefs:v1';
  const CACHE_PREFIX = 'clean_interface:cache:v1:';
  const CACHE_TTL_MS = 3 * 60 * 1000;
  const PAGES_PER_BATCH = 20;
  const REQUEST_TIMEOUT_MS = 15000;
  const FETCH_CONCURRENCY = 3;
  const LISTING_SELECTOR = '[data-testid="listing-container"]';
  const VALID_SORTS = new Set(['price-asc', 'price-desc', 'recent', 'original']);
  const DEFAULT_PREFS = Object.freeze({
    min: '',
    max: '',
    sort: 'price-asc',
    hidePromo: true,
  });

  const euroNumber = new Intl.NumberFormat('it-IT', {
    maximumFractionDigits: 2,
  });
  const euroDate = new Intl.DateTimeFormat('it-IT', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  let activeRun = null;
  let syncTimer = 0;
  let navigationHooked = false;

  function readPrefs() {
    try {
      const stored = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      return {
        min: typeof stored.min === 'string' ? stored.min : DEFAULT_PREFS.min,
        max: typeof stored.max === 'string' ? stored.max : DEFAULT_PREFS.max,
        sort: VALID_SORTS.has(stored.sort) ? stored.sort : DEFAULT_PREFS.sort,
        hidePromo:
          typeof stored.hidePromo === 'boolean' ? stored.hidePromo : DEFAULT_PREFS.hidePromo,
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  function writePrefs(prefs) {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch {
    }
  }

  function canonicalUrl(href) {
    const url = new URL(href);
    url.searchParams.delete('o');
    url.searchParams.delete('page');
    url.hash = '';
    return url.href;
  }

  function pageUrl(canonical, page) {
    const url = new URL(canonical);
    url.searchParams.set('o', String(page));
    return url.href;
  }

  function safeHttpUrl(value, base) {
    if (typeof value !== 'string' || !value.trim()) return '';
    try {
      const url = new URL(value, base);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch {
      return '';
    }
  }

  function imageUrl(value) {
    const raw = safeHttpUrl(value, location.origin);
    if (!raw) return '';
    try {
      const url = new URL(raw);
      url.searchParams.set('rule', 'vertical-mini-card-2x-auto');
      return url.href;
    } catch {
      return '';
    }
  }

  function priceFrom(item) {
    const values = item?.features?.['/price']?.values;
    if (!Array.isArray(values) || values.length !== 1) return null;
    const raw = String(values[0]?.key ?? values[0]?.value ?? '')
      .replace(/\s/g, '')
      .replace(',', '.');
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function normalizeItem(item, index) {
    const geo = item?.geo || {};
    const town = String(geo.town?.value || geo.city?.value || geo.region?.value || '').trim();
    const province = String(geo.city?.shortName || '').trim();
    const place = town && province ? `${town} (${province})` : town || province;
    const price = priceFrom(item);
    const date = typeof item?.date === 'string' ? item.date : '';
    const timestamp = Date.parse(date.replace(' ', 'T'));
    const url = safeHttpUrl(item?.urls?.default || item?.urls?.mobile || '', location.origin);
    const image = imageUrl(item?.images?.find((entry) => entry?.cdnBaseUrl)?.cdnBaseUrl);
    const seller = item?.advertiser?.shopName || item?.advertiser?.name || '';

    return {
      id: String(item?.urn || url || `${item?.subject || 'annuncio'}:${index}`),
      title: String(item?.subject || 'Annuncio senza titolo').trim(),
      price,
      promo: Array.isArray(item?.features?.['/promotions']?.values)
        ? item.features['/promotions'].values.length > 0
        : false,
      url,
      image,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
      date: date.slice(0, 10),
      place,
      seller: String(seller).trim(),
    };
  }

  function parsePageHtml(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const script = doc.querySelector('script#__NEXT_DATA__');
    if (!script) throw new Error('Dati di ricerca assenti');

    const next = JSON.parse(script.textContent);
    const state = next?.props?.pageProps?.initialState;
    const items = state?.items;
    if (!items || !Array.isArray(items.originalList)) {
      throw new Error('Nessun annuncio trovato');
    }

    const original = items.originalList
      .filter((item) => item && item.kind === 'AdItem')
      .map(normalizeItem);

    return {
      items: original,
      total: Number.isFinite(Number(items.total)) ? Number(items.total) : original.length,
      totalPages: Math.max(1, Number(items.totalPages) || 1),
      galleryCount: Array.isArray(items.galleryList) ? items.galleryList.length : 0,
      query: String(state?.search?.query || new URL(location.href).searchParams.get('q') || '').trim(),
    };
  }

  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Operazione annullata', 'AbortError'));
        },
        { once: true },
      );
    });
  }

  async function fetchPage(url, signal) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const abortRequest = () => controller.abort();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
      if (signal.aborted) {
        clearTimeout(timer);
        throw new DOMException('Operazione annullata', 'AbortError');
      }
      signal.addEventListener('abort', abortRequest, { once: true });
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          credentials: 'same-origin',
          headers: { Accept: 'text/html,application/xhtml+xml' },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return parsePageHtml(await response.text());
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = timedOut ? new Error('Richiesta scaduta') : error;
        if (attempt === 0) await wait(650, signal);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abortRequest);
      }
    }
    throw lastError;
  }

  function readCache(canonical) {
    try {
      const cached = JSON.parse(sessionStorage.getItem(CACHE_PREFIX + canonical) || 'null');
      if (!cached || cached.savedAt + CACHE_TTL_MS < Date.now()) return null;
      if (!Array.isArray(cached.items) || !cached.items.length) return null;
      return cached;
    } catch {
      return null;
    }
  }

  function writeCache(canonical, dataset) {
    try {
      sessionStorage.setItem(
        CACHE_PREFIX + canonical,
        JSON.stringify({ ...dataset, savedAt: Date.now(), fromCache: false }),
      );
    } catch {
    }
  }

  async function fetchPageRange(canonical, fromPage, toPage, signal, onProgress) {
    const pageCount = toPage - fromPage + 1;
    const pages = new Array(pageCount);
    const failures = [];
    let nextPage = fromPage;
    let completed = 0;

    async function worker() {
      while (!signal.aborted) {
        const pageNumber = nextPage;
        nextPage += 1;
        if (pageNumber > toPage) return;
        try {
          pages[pageNumber - fromPage] = await fetchPage(
            pageUrl(canonical, pageNumber),
            signal,
          );
        } catch (error) {
          if (signal.aborted || error?.name === 'AbortError') throw error;
          failures.push({ page: pageNumber, message: error?.message || 'Errore sconosciuto' });
        }
        completed += 1;
        onProgress(completed, pageCount);
      }
    }

    const workers = [];
    for (let i = 0; i < Math.min(FETCH_CONCURRENCY, pageCount); i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return { pages, failures };
  }

  async function loadDataset(canonical, signal, onProgress) {
    const cached = readCache(canonical);
    if (cached) {
      if (!Number.isFinite(cached.requestedPageCount)) {
        cached.requestedPageCount = cached.truncated
          ? Math.min(PAGES_PER_BATCH, cached.fullPageCount)
          : cached.fullPageCount;
      }
      return { ...cached, fromCache: true };
    }

    const first = await fetchPage(pageUrl(canonical, 1), signal);
    const fullPageCount = Math.max(1, first.totalPages);
    const pageCount = Math.min(fullPageCount, PAGES_PER_BATCH);
    const pages = new Array(pageCount);
    const failures = [];
    pages[0] = first;
    onProgress(1, pageCount);

    if (pageCount > 1) {
      const range = await fetchPageRange(
        canonical,
        2,
        pageCount,
        signal,
        (done) => onProgress(done + 1, pageCount),
      );
      for (let index = 0; index < range.pages.length; index += 1) {
        pages[index + 1] = range.pages[index];
      }
      failures.push(...range.failures);
    }

    const seen = new Set();
    const items = [];
    let galleryCount = 0;
    let officialTotal = first.total;
    for (const page of pages) {
      if (!page) continue;
      galleryCount += page.galleryCount;
      officialTotal = Math.max(officialTotal, page.total);
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }

    failures.sort((a, b) => a.page - b.page);
    const dataset = {
      items,
      officialTotal,
      fullPageCount,
      requestedPageCount: pageCount,
      loadedPageCount: pages.filter(Boolean).length,
      galleryCount,
      failures,
      truncated: pageCount < fullPageCount,
      query: first.query,
      fromCache: false,
    };

    if (!failures.length && !dataset.truncated) writeCache(canonical, dataset);
    return dataset;
  }

  const STYLES = `
    :host {
      display: block;
      color: #1f2328;
      font: 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --accent: #e1000f;
      --ink: #1f2328;
      --muted: #667085;
      --line: #e4e7ec;
      --soft: #f7f8fa;
      --ok: #067647;
    }
    *, *::before, *::after { box-sizing: border-box; }
    button, input, select { font: inherit; }
    .shell {
      width: min(1400px, calc(100% - 32px));
      margin: 16px auto 48px;
    }
    .toolbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: 12px 14px;
      padding: 14px 16px;
      border: 1px solid var(--line);
      border-radius: 16px;
      background: rgba(255, 255, 255, .96);
      box-shadow: 0 8px 26px rgba(16, 24, 40, .1);
      backdrop-filter: blur(10px);
    }
    .identity {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 170px;
      margin-right: auto;
      align-self: center;
    }
    .mark {
      display: grid;
      width: 34px;
      height: 34px;
      place-items: center;
      border-radius: 10px;
      background: var(--accent);
      color: white;
      font-weight: 850;
      letter-spacing: -.04em;
    }
    .identity strong { display: block; font-size: 15px; line-height: 1.15; }
    .identity small {
      display: block;
      max-width: 220px;
      overflow: hidden;
      color: var(--muted);
      font-size: 12px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .field { display: grid; gap: 4px; }
    .field > span, .check > span {
      color: #475467;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: .04em;
      text-transform: uppercase;
    }
    .price-field { width: 118px; }
    .sort-field { width: 200px; }
    input[type="number"], select {
      height: 38px;
      border: 1px solid #cfd4dc;
      border-radius: 9px;
      background: #fff;
      color: var(--ink);
      outline: none;
    }
    input[type="number"] { width: 100%; padding: 0 10px; }
    select { width: 100%; padding: 0 30px 0 10px; cursor: pointer; }
    input[type="number"]:focus, select:focus {
      border-color: #7aa7ff;
      box-shadow: 0 0 0 3px rgba(47, 107, 255, .15);
    }
    .check {
      display: flex;
      height: 38px;
      align-items: center;
      gap: 7px;
      padding: 0 3px;
      cursor: pointer;
      user-select: none;
    }
    .check input { width: 17px; height: 17px; accent-color: var(--accent); cursor: pointer; }
    .check > span { color: #344054; font-size: 12px; letter-spacing: 0; text-transform: none; }
    .btn {
      height: 38px;
      padding: 0 13px;
      border: 1px solid #cfd4dc;
      border-radius: 9px;
      background: white;
      color: #344054;
      font-weight: 650;
      cursor: pointer;
    }
    .btn:hover { border-color: #98a2b3; background: var(--soft); }
    .btn:focus-visible { outline: 3px solid rgba(47, 107, 255, .25); outline-offset: 1px; }
    .btn:disabled { cursor: wait; opacity: .65; }
    .btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
    .btn.icon { width: 38px; padding: 0; font-size: 17px; }
    .summary {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 7px 9px;
      min-height: 42px;
      padding: 11px 4px 7px;
    }
    .summary strong { margin-right: 2px; font-size: 16px; }
    .summary .of { margin-right: auto; color: var(--muted); }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 8px;
      border: 1px solid var(--line);
      border-radius: 999px;
      background: #fff;
      color: #475467;
      font-size: 12px;
      white-space: nowrap;
    }
    .pill.good { border-color: #abefc6; background: #ecfdf3; color: var(--ok); }
    .notice {
      margin: 3px 0 12px;
      padding: 10px 12px;
      border: 1px solid #fedf89;
      border-radius: 10px;
      background: #fffaeb;
      color: #7a2e0e;
      font-size: 13px;
    }
    .notice.error { border-color: #fecdca; background: #fef3f2; color: #912018; }
    .notice[hidden], .empty[hidden], .loading[hidden], .grid[hidden] { display: none; }
    .notice .btn { height: 32px; margin-left: 8px; }
    .loading {
      display: grid;
      min-height: 260px;
      place-items: center;
      color: var(--muted);
      text-align: center;
    }
    .spinner {
      width: 30px;
      height: 30px;
      margin: 0 auto 10px;
      border: 3px solid #e4e7ec;
      border-top-color: var(--accent);
      border-radius: 50%;
      animation: spin .8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 1.8s; } }
    .empty {
      padding: 56px 20px;
      border: 1px dashed #cfd4dc;
      border-radius: 16px;
      color: var(--muted);
      text-align: center;
    }
    .empty strong { display: block; margin-bottom: 5px; color: var(--ink); font-size: 17px; }
    .empty .btn { margin-top: 14px; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(205px, 1fr));
      gap: 16px;
      align-items: stretch;
    }
    .card {
      display: flex;
      min-width: 0;
      flex-direction: column;
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 15px;
      background: #fff;
      box-shadow: 0 1px 2px rgba(16, 24, 40, .04);
      transition: transform .16s ease, box-shadow .16s ease, border-color .16s ease;
    }
    .card:hover {
      transform: translateY(-2px);
      border-color: #d0d5dd;
      box-shadow: 0 10px 24px rgba(16, 24, 40, .1);
    }
    .media {
      position: relative;
      display: grid;
      aspect-ratio: 4 / 3;
      overflow: hidden;
      place-items: center;
      background: linear-gradient(135deg, #f2f4f7, #e4e7ec);
      color: #98a2b3;
      font-size: 12px;
    }
    .media img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
      background: #f2f4f7;
    }
    .badge {
      position: absolute;
      top: 9px;
      left: 9px;
      z-index: 1;
      padding: 3px 8px;
      border-radius: 999px;
      background: #fff;
      box-shadow: 0 2px 8px rgba(16, 24, 40, .15);
      color: #b42318;
      font-size: 11px;
      font-weight: 800;
      letter-spacing: .03em;
      text-transform: uppercase;
    }
    .body {
      display: flex;
      min-height: 132px;
      flex: 1;
      flex-direction: column;
      padding: 12px 13px 13px;
    }
    .title {
      display: -webkit-box;
      margin: 0 0 8px;
      overflow: hidden;
      font-size: 15px;
      font-weight: 720;
      line-height: 1.3;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }
    .title a { color: var(--ink); text-decoration: none; }
    .title a:hover { color: var(--accent); }
    .price {
      margin-bottom: 9px;
      color: var(--ink);
      font-size: 20px;
      font-weight: 820;
      letter-spacing: -.025em;
    }
    .price.unknown { color: var(--muted); font-size: 14px; font-weight: 650; letter-spacing: 0; }
    .meta {
      display: flex;
      flex-wrap: wrap;
      gap: 3px 7px;
      margin-top: auto;
      color: var(--muted);
      font-size: 12px;
    }
    .meta .sep { color: #c4c9d1; }
    .seller {
      margin-top: 5px;
      overflow: hidden;
      color: #475467;
      font-size: 11px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    @media (max-width: 900px) {
      .shell { width: min(100% - 20px, 1400px); margin-top: 10px; }
      .toolbar { position: static; padding: 12px; }
      .identity { width: 100%; }
      .price-field { width: calc(50% - 7px); }
      .sort-field { flex: 1 1 190px; }
      .check { flex: 1 1 auto; }
    }
    @media (max-width: 520px) {
      .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
      .body { min-height: 126px; padding: 10px; }
      .title { font-size: 14px; }
      .price { font-size: 18px; }
      .media { aspect-ratio: 1 / 1; }
      .toolbar { border-radius: 12px; }
      .summary .of { width: calc(100% - 110px); }
    }
  `;

  const SHELL_HTML = `
    <style>${STYLES}</style>
    <main class="shell">
      <section class="toolbar">
        <div class="identity">
          <span class="mark" aria-hidden="true">S</span>
          <div>
            <strong>Deshittify subito</strong>
            <small id="sp-query">Ricerca...</small>
          </div>
        </div>
        <label class="field price-field">
          <span>Prezzo min €</span>
          <input id="sp-min" type="number" inputmode="numeric" min="0" step="1" placeholder="0">
        </label>
        <label class="field price-field">
          <span>Prezzo max €</span>
          <input id="sp-max" type="number" inputmode="numeric" min="0" step="1" placeholder="∞">
        </label>
        <label class="field sort-field">
          <span>Ordina per</span>
          <select id="sp-sort">
            <option value="price-asc">Prezzo crescente</option>
            <option value="price-desc">Prezzo decrescente</option>
            <option value="recent">Più recenti</option>
            <option value="original">Default</option>
          </select>
        </label>
        <label class="check">
          <input id="sp-hide-promo" type="checkbox">
          <span>Nascondi Promo</span>
        </label>
        <button id="sp-reset" class="btn" type="button">Azzera</button>
        <button id="sp-refresh" class="btn icon" type="button">↻</button>
      </section>

      <div class="summary" aria-live="polite">
        <strong id="sp-visible-count">…</strong>
        <span id="sp-total-count" class="of"></span>
        <span id="sp-gallery-pill" class="pill good" hidden></span>
        <span id="sp-promo-pill" class="pill" hidden></span>
        <span id="sp-out-pill" class="pill" hidden></span>
      </div>
      <div id="sp-notice" class="notice" hidden></div>
      <div id="sp-loading" class="loading" hidden>
        <div>
          <div class="spinner" aria-hidden="true"></div>
          <div id="sp-loading-label">Loading...</div>
        </div>
      </div>
      <div id="sp-empty" class="empty" hidden></div>
      <section id="sp-grid" class="grid" hidden></section>
    </main>
  `;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function createLink(item, text, className) {
    if (!item.url) return el('span', className, text);
    const link = el('a', className, text);
    link.href = item.url;
    return link;
  }

  function formatPrice(price) {
    return `${euroNumber.format(price)} €`;
  }

  function formatDate(item) {
    if (!item.timestamp) return '';
    return euroDate.format(new Date(item.timestamp));
  }

  function createCard(item) {
    const card = el('article', 'card');

    const media = el('div', 'media');
    media.append(el('span', '', 'Nessuna foto'));
    if (item.promo) media.append(el('span', 'badge', 'Promo'));
    if (item.image) {
      const image = document.createElement('img');
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.src = item.image;
      image.addEventListener('error', () => image.remove(), { once: true });
      media.append(image);
    }
    if (item.url) {
      const imageLink = createLink(item, '', '');
      imageLink.replaceChildren(media);
      imageLink.setAttribute('aria-label', `Apri annuncio: ${item.title}`);
      imageLink.style.textDecoration = 'none';
      card.append(imageLink);
    } else {
      card.append(media);
    }

    const body = el('div', 'body');
    const title = el('h3', 'title');
    title.append(createLink(item, item.title, ''));
    body.append(title);

    if (item.price === null) {
      body.append(el('div', 'price unknown', 'Prezzo indefinito'));
    } else {
      body.append(el('div', 'price', formatPrice(item.price)));
    }

    const meta = el('div', 'meta');
    const date = formatDate(item);
    if (item.place) meta.append(el('span', '', item.place));
    if (item.place && date) meta.append(el('span', 'sep', '•'));
    if (date) meta.append(el('time', '', date));
    if (date) meta.querySelector('time').dateTime = item.date;
    body.append(meta);
    if (item.seller) body.append(el('div', 'seller', item.seller));

    card.append(body);
    return card;
  }

  function parseBound(value) {
    if (String(value).trim() === '') return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }

  function sortItems(items, sort) {
    if (sort === 'original') return items;
    return items.slice().sort((left, right) => {
      if (sort === 'recent') {
        return right.item.timestamp - left.item.timestamp || left.index - right.index;
      }

      const a = left.item.price;
      const b = right.item.price;
      if (a === null && b === null) return left.index - right.index;
      if (a === null) return 1;
      if (b === null) return -1;
      if (a === b) return left.index - right.index;
      return sort === 'price-desc' ? b - a : a - b;
    });
  }

  function mount(listing, canonical) {
    const host = document.createElement('div');
    host.id = HOST_ID;
    listing.parentNode.insertBefore(host, listing);
    document.documentElement.classList.add(ACTIVE_CLASS);

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = SHELL_HTML;

    const refs = {
      query: shadow.getElementById('sp-query'),
      min: shadow.getElementById('sp-min'),
      max: shadow.getElementById('sp-max'),
      sort: shadow.getElementById('sp-sort'),
      hidePromo: shadow.getElementById('sp-hide-promo'),
      reset: shadow.getElementById('sp-reset'),
      refresh: shadow.getElementById('sp-refresh'),
      visibleCount: shadow.getElementById('sp-visible-count'),
      totalCount: shadow.getElementById('sp-total-count'),
      galleryPill: shadow.getElementById('sp-gallery-pill'),
      promoPill: shadow.getElementById('sp-promo-pill'),
      outPill: shadow.getElementById('sp-out-pill'),
      notice: shadow.getElementById('sp-notice'),
      loading: shadow.getElementById('sp-loading'),
      loadingLabel: shadow.getElementById('sp-loading-label'),
      empty: shadow.getElementById('sp-empty'),
      grid: shadow.getElementById('sp-grid'),
    };

    const run = {
      listing,
      canonical,
      host,
      shadow,
      refs,
      prefs: readPrefs(),
      dataset: null,
      controller: null,
      generation: 0,
      applyTimer: 0,
    };
    activeRun = run;

    refs.min.value = run.prefs.min;
    refs.max.value = run.prefs.max;
    refs.sort.value = run.prefs.sort;
    refs.hidePromo.checked = run.prefs.hidePromo;

    function saveAndApply(delay = 0) {
      writePrefs(run.prefs);
      clearTimeout(run.applyTimer);
      if (delay) {
        run.applyTimer = setTimeout(() => applyFilters(run), delay);
      } else {
        applyFilters(run);
      }
    }

    refs.min.addEventListener('input', () => {
      run.prefs.min = refs.min.value;
      saveAndApply(140);
    });
    refs.max.addEventListener('input', () => {
      run.prefs.max = refs.max.value;
      saveAndApply(140);
    });
    refs.sort.addEventListener('change', () => {
      run.prefs.sort = VALID_SORTS.has(refs.sort.value) ? refs.sort.value : DEFAULT_PREFS.sort;
      saveAndApply();
    });
    refs.hidePromo.addEventListener('change', () => {
      run.prefs.hidePromo = refs.hidePromo.checked;
      saveAndApply();
    });
    refs.reset.addEventListener('click', () => {
      run.prefs = { ...DEFAULT_PREFS };
      refs.min.value = '';
      refs.max.value = '';
      refs.sort.value = DEFAULT_PREFS.sort;
      refs.hidePromo.checked = DEFAULT_PREFS.hidePromo;
      saveAndApply();
      refs.min.focus();
    });
    refs.refresh.addEventListener('click', () => {
      try {
        sessionStorage.removeItem(CACHE_PREFIX + canonical);
      } catch {
      }
      beginLoad(run);
    });

    beginLoad(run);
  }

  function showLoading(run) {
    const { refs } = run;
    refs.loading.hidden = false;
    refs.grid.hidden = true;
    refs.empty.hidden = true;
    refs.notice.hidden = true;
    refs.notice.className = 'notice';
    refs.notice.replaceChildren();
    refs.visibleCount.textContent = '…';
    refs.totalCount.textContent = '';
    refs.galleryPill.hidden = true;
    refs.promoPill.hidden = true;
    refs.outPill.hidden = true;
    refs.loadingLabel.textContent = 'Caricamento...';
    refs.grid.replaceChildren();
  }

  function showError(run, message) {
    const { refs } = run;
    refs.loading.hidden = true;
    refs.grid.hidden = true;
    refs.empty.hidden = true;
    refs.notice.hidden = false;
    refs.notice.className = 'notice error';
    refs.notice.replaceChildren();
    refs.notice.append(document.createTextNode(`${message} `));
    const retry = el('button', 'btn', 'Riprova');
    retry.type = 'button';
    retry.addEventListener('click', () => beginLoad(run));
    refs.notice.append(retry);
    refs.visibleCount.textContent = 'Errore';
  }

  function renderDatasetNotice(run) {
    const { refs } = run;
    const dataset = run.dataset;
    if (!dataset) return;
    const notices = [];
    if (dataset.failures.length) {
      const nums = dataset.failures.map((failure) => failure.page).join(', ');
      notices.push(`Caricamento parziale: impossibile caricare pagine ${nums}.`);
    }
    if (dataset.truncated) {
      notices.push(
        `Troppi annunci: caricati ${dataset.items.length} di ${dataset.requestedPageCount} pagine su ${dataset.fullPageCount}.`,
      );
    }
    if (!notices.length) {
      refs.notice.hidden = true;
      refs.notice.replaceChildren();
      return;
    }

    refs.notice.hidden = false;
    refs.notice.className = 'notice';
    refs.notice.replaceChildren(document.createTextNode(notices.join(' ')));

    if (dataset.truncated) {
      const remaining = dataset.fullPageCount - dataset.requestedPageCount;
      const batchSize = Math.min(PAGES_PER_BATCH, remaining);
      let label = batchSize === 1
        ? 'Carica un’altra pagina'
        : `Carica altre ${batchSize} pagine`;
      if (run.loadingMore && run.batchState) {
        label = `Caricamento pagine ${run.batchState.fromPage}–${run.batchState.toPage}... ${run.batchState.done}/${run.batchState.total}`;
      }
      const loadMore = el('button', 'btn', label);
      loadMore.type = 'button';
      loadMore.disabled = run.loadingMore;
      loadMore.addEventListener('click', () => loadAdditionalPages(run));
      refs.notice.append(loadMore);
    }
  }

  async function loadAdditionalPages(run) {
    const dataset = run.dataset;
    if (!dataset || run.loadingMore || dataset.requestedPageCount >= dataset.fullPageCount) return;
    const fromPage = dataset.requestedPageCount + 1;
    const toPage = Math.min(dataset.fullPageCount, fromPage + PAGES_PER_BATCH - 1);
    const controller = new AbortController();
    run.controller = controller;
    run.loadingMore = true;
    run.batchState = {
      fromPage,
      toPage,
      done: 0,
      total: toPage - fromPage + 1,
    };
    renderDatasetNotice(run);

    try {
      const range = await fetchPageRange(
        run.canonical,
        fromPage,
        toPage,
        controller.signal,
        (done) => {
          if (controller.signal.aborted || run.controller !== controller) return;
          run.batchState.done = done;
          renderDatasetNotice(run);
        },
      );
      if (controller.signal.aborted || run.controller !== controller) return;

      const seen = new Set(dataset.items.map((item) => item.id));
      let loadedPages = 0;
      for (const page of range.pages) {
        if (!page) continue;
        loadedPages += 1;
        dataset.galleryCount += page.galleryCount;
        dataset.officialTotal = Math.max(dataset.officialTotal, page.total);
        for (const item of page.items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          dataset.items.push(item);
        }
      }
      dataset.loadedPageCount += loadedPages;
      dataset.failures = dataset.failures
        .filter((failure) => failure.page < fromPage || failure.page > toPage)
        .concat(range.failures)
        .sort((left, right) => left.page - right.page);
      if (loadedPages > 0) dataset.requestedPageCount = toPage;
      dataset.truncated = dataset.requestedPageCount < dataset.fullPageCount;
      dataset.fromCache = false;
      if (!dataset.failures.length && !dataset.truncated) {
        writeCache(run.canonical, dataset);
      }
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return;
      dataset.failures.push({
        page: fromPage,
        message: error?.message || 'Errore sconosciuto',
      });
    }

    if (run.controller !== controller) return;
    run.loadingMore = false;
    run.batchState = null;
    renderDatasetNotice(run);
    applyFilters(run);
  }

  async function beginLoad(run) {
    if (run.controller) run.controller.abort();
    const controller = new AbortController();
    run.controller = controller;
    const generation = ++run.generation;
    run.dataset = null;
    run.loadingMore = false;
    run.batchState = null;
    showLoading(run);

    try {
      const dataset = await loadDataset(run.canonical, controller.signal, (done, total) => {
        if (generation !== run.generation || controller.signal.aborted) return;
        run.refs.loadingLabel.textContent =
          total > 1
            ? `Caricamento totale... ${done}/${total} pagine`
            : 'Caricamento risultati...';
      });
      if (generation !== run.generation || controller.signal.aborted) return;
      run.dataset = dataset;
      run.refs.loading.hidden = true;
      run.refs.notice.hidden = true;
      run.refs.notice.replaceChildren();

      const labelParts = [];
      if (dataset.query) labelParts.push(`Ricerca “${dataset.query}”`);
      else labelParts.push('Ricerca Subito');
      if (dataset.fromCache) labelParts.push('dati in cache');
      run.refs.query.textContent = labelParts.join(' · ');

      run.loadingMore = false;
      run.batchState = null;
      renderDatasetNotice(run);
      applyFilters(run);
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return;
      if (generation !== run.generation) return;
      showError(
        run,
        `Impossiible caricare i risultati (${error?.message || 'unknow'}).`,
      );
    }
  }

  function applyFilters(run) {
    const dataset = run.dataset;
    if (!dataset) return;
    const { refs, prefs } = run;

    const min = parseBound(prefs.min);
    const max = parseBound(prefs.max);
    const invalidRange = min !== null && max !== null && min > max;
    const hasRange = min !== null || max !== null;

    let candidates = dataset.items.map((item, index) => ({ item, index }));
    const promoHidden = prefs.hidePromo ? candidates.filter(({ item }) => item.promo).length : 0;
    if (prefs.hidePromo) candidates = candidates.filter(({ item }) => !item.promo);

    let outOfRange = 0;
    let visible = candidates;
    if (invalidRange) {
      visible = [];
    } else if (hasRange) {
      visible = candidates.filter(({ item }) => {
        const fits =
          item.price !== null &&
          (min === null || item.price >= min) &&
          (max === null || item.price <= max);
        if (!fits) outOfRange += 1;
        return fits;
      });
    }
    visible = sortItems(visible, prefs.sort);

    refs.visibleCount.textContent = `${visible.length} ${visible.length === 1 ? 'risultato' : 'risultati'}`;
    refs.totalCount.textContent = `su ${dataset.items.length} annunci caricati`;

    refs.galleryPill.hidden = dataset.galleryCount === 0;
    refs.galleryPill.textContent =
      dataset.galleryCount === 1
        ? '1 vetrina rimossa'
        : `${dataset.galleryCount} vetrine rimosse`;

    refs.promoPill.hidden = promoHidden === 0;
    refs.promoPill.textContent =
      promoHidden === 1 ? '1 Promo nascosto' : `${promoHidden} Promo nascosti`;

    refs.outPill.hidden = invalidRange || !hasRange || outOfRange === 0;
    refs.outPill.textContent =
      outOfRange === 1 ? '1 fuori fascia' : `${outOfRange} fuori fascia`;

    if (invalidRange) {
      refs.grid.hidden = true;
      refs.grid.replaceChildren();
      refs.empty.hidden = false;
      refs.empty.replaceChildren(
        el('strong', '', 'Min > max')
      );
      return;
    }

    if (!visible.length) {
      refs.grid.hidden = true;
      refs.grid.replaceChildren();
      refs.empty.hidden = false;
      refs.empty.replaceChildren(
        el('strong', '', 'Nessun annuncio')
      );
      const reset = el('button', 'btn primary', 'Reset filtri');
      reset.type = 'button';
      reset.addEventListener('click', () => refs.reset.click());
      refs.empty.append(reset);
      return;
    }

    refs.empty.hidden = true;
    refs.grid.hidden = false;
    const fragment = document.createDocumentFragment();
    for (const { item } of visible) fragment.append(createCard(item));
    refs.grid.replaceChildren(fragment);
  }

  function unmount() {
    if (!activeRun) return;
    if (activeRun.controller) activeRun.controller.abort();
    clearTimeout(activeRun.applyTimer);
    activeRun.host.remove();
    activeRun = null;
    document.documentElement.classList.remove(ACTIVE_CLASS);
  }

  function syncWithPage() {
    const listing = document.querySelector(LISTING_SELECTOR);
    if (!listing) {
      unmount();
      return;
    }

    const canonical = canonicalUrl(location.href);
    if (
      activeRun &&
      activeRun.listing === listing &&
      activeRun.host.isConnected &&
      activeRun.canonical === canonical
    ) {
      return;
    }

    unmount();
    mount(listing, canonical);
  }

  function queueSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncWithPage, 60);
  }

  function installStyle() {
    const style = document.createElement('style');
    style.id = 'clean_interface_site_style';
    style.textContent = `
      html.${ACTIVE_CLASS} ${LISTING_SELECTOR},
      html.${ACTIVE_CLASS} nav.pagination-container {
        display: none !important;
      }
    `;
    (document.head || document.documentElement).append(style);
  }

  function hookNavigation() {
    if (navigationHooked) return;
    navigationHooked = true;
    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      if (typeof original !== 'function') continue;
      history[method] = function (...args) {
        const result = original.apply(this, args);
        queueSync();
        return result;
      };
    }
    window.addEventListener('popstate', queueSync);
  }

  installStyle();
  hookNavigation();
  new MutationObserver(queueSync).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  queueSync();
})();
