#!/usr/bin/env node
/**
 * Coletor Tabela FIPE — Honda Civic G10 (Compatível com GitHub Actions / Cloud + Local)
 * Zero dependências externas (Node.js 20+ nativo).
 *
 * Estratégia Multi-Fonte Resiliente:
 *   1. API REST Parallelum v2 (fipe.parallelum.com.br/api/v2) — compatível com IPs de nuvem
 *      (GitHub Actions / Azure) sem bloqueio WAF da Cloudflare; cobre consultas de referências
 *      e os últimos 3 meses completos em 1 requisição por veículo (/history).
 *   2. Fallback Parallelum v1 (parallelum.com.br/fipe/api/v1) para o mês vigente.
 *   3. Endpoint direto FIPE (veiculos.fipe.org.br) para backfills históricos longos (>3 meses)
 *      executados localmente a partir de IP residencial no Brasil.
 *
 * Exemplos:
 *   node scripts/fetch-fipe.mjs                 # Verifica/coleta o mês mais recente
 *   node scripts/fetch-fipe.mjs --months 2      # Verifica os últimos 2 meses (padrão GitHub Actions)
 *   node scripts/fetch-fipe.mjs --months 24     # Backfill histórico local (24 meses)
 *   node scripts/fetch-fipe.mjs --rebuild-only  # Regera CSV e bundle do dashboard sem rede
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const CATALOG_PATH = path.join(ROOT_DIR, "config", "catalog.json");
const SPECS_PATH = path.join(ROOT_DIR, "config", "specs_g10.json");
const REGIONAL_MARKET_PATH = path.join(ROOT_DIR, "data", "regional_market.json");
const HISTORY_JSON_PATH = path.join(ROOT_DIR, "data", "fipe_history.json");
const HISTORY_CSV_PATH = path.join(ROOT_DIR, "data", "fipe_history.csv");
const DOCS_JSON_PATH = path.join(ROOT_DIR, "docs", "data.json");
const DOCS_JS_PATH = path.join(ROOT_DIR, "docs", "data.js");
const DOCS_INDEX_HTML_PATH = path.join(ROOT_DIR, "docs", "index.html");

const PARALLELUM_V2_BASE = "https://fipe.parallelum.com.br/api/v2";
const PARALLELUM_V1_BASE = "https://parallelum.com.br/fipe/api/v1";
const FIPE_DIRECT_BASE = "https://veiculos.fipe.org.br/api/veiculos";

const PT_MONTHS = {
  janeiro: { num: "01", short: "Jan" },
  fevereiro: { num: "02", short: "Fev" },
  marco: { num: "03", short: "Mar" },
  "março": { num: "03", short: "Mar" },
  abril: { num: "04", short: "Abr" },
  maio: { num: "05", short: "Mai" },
  junho: { num: "06", short: "Jun" },
  julho: { num: "07", short: "Jul" },
  agosto: { num: "08", short: "Ago" },
  setembro: { num: "09", short: "Set" },
  outubro: { num: "10", short: "Out" },
  novembro: { num: "11", short: "Nov" },
  dezembro: { num: "12", short: "Dez" }
};

function parseArgs(argv) {
  const args = { months: 1, force: false, rebuildOnly: false, delayMs: 450 };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--months" && argv[i + 1]) {
      args.months = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    } else if (token === "--delay" && argv[i + 1]) {
      args.delayMs = Math.max(200, Number.parseInt(argv[++i], 10) || 450);
    } else if (token === "--force") {
      args.force = true;
    } else if (token === "--rebuild-only") {
      args.rebuildOnly = true;
    }
  }
  return args;
}

function parseReferenceMonth(rawMes) {
  const clean = String(rawMes || "")
    .trim()
    .toLowerCase()
    .replace(/\s+de\s+/g, "/");
  const [monthName, yearStr] = clean.split("/").map((s) => s.trim());
  const info = PT_MONTHS[monthName];
  if (!info || !/^\d{4}$/.test(yearStr)) {
    throw new Error(`Formato de mês FIPE inesperado: "${rawMes}"`);
  }
  return {
    yearMonth: `${yearStr}-${info.num}`,
    label: `${info.short}/${yearStr.slice(2)}`,
    fullLabel: `${monthName.charAt(0).toUpperCase() + monthName.slice(1)}/${yearStr}`
  };
}

function parseBrlValue(valorStr) {
  const numeric = String(valorStr || "")
    .replace(/[^\d,.-]/g, "")
    .replace(/\./g, "")
    .replace(",", ".");
  const value = Number.parseFloat(numeric);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Valor BRL inválido retornado pela FIPE: "${valorStr}"`);
  }
  return Math.round(value * 100) / 100;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildParallelumHeaders() {
  const headers = {
    Accept: "application/json",
    "User-Agent": "civic-g10-price-tracker/1.1"
  };
  if (process.env.FIPE_API_TOKEN) {
    headers["X-Subscription-Token"] = process.env.FIPE_API_TOKEN;
  }
  return headers;
}

async function httpJson(url, options = {}, retries = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });
      clearTimeout(timer);

      if (response.status === 429) {
        const retryAfterSec = Number.parseInt(response.headers.get("retry-after") || "", 10);
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec * 1000
            : 15000 + attempt * 10000;
        console.warn(
          `  [Rate Limit 429] Aguardando ${Math.round(waitMs / 1000)}s (tentativa ${attempt}/${retries})...`
        );
        await sleep(waitMs);
        continue;
      }

      // Não insiste em 401/403 (ex.: bloqueio WAF em IP de datacenter) para acionar fallback imediato
      if (response.status === 401 || response.status === 403) {
        const err = new Error(`HTTP ${response.status} ${response.statusText} (${url})`);
        err.status = response.status;
        throw err;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText} (${url})`);
      }

      return await response.json();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (err.status === 401 || err.status === 403) {
        throw err;
      }
      if (attempt < retries) {
        const backoff = 1500 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 400);
        console.warn(
          `  [Retry ${attempt}/${retries}] ${err.message} — aguardando ${Math.round(backoff / 1000)}s...`
        );
        await sleep(backoff);
      }
    }
  }
  throw lastErr || new Error(`Falha ao consultar ${url}`);
}

/**
 * Obtém a lista de tabelas de referência da FIPE priorizando Parallelum v2 (cloud-friendly)
 * com fallback para o endpoint direto da FIPE.
 */
async function fetchReferenceTables() {
  try {
    const refs = await httpJson(`${PARALLELUM_V2_BASE}/references`, {
      method: "GET",
      headers: buildParallelumHeaders()
    });
    if (Array.isArray(refs) && refs.length > 0) {
      return refs.map((r) => ({
        refCode: Number(r.code),
        rawMes: r.month,
        ...parseReferenceMonth(r.month)
      }));
    }
  } catch (err) {
    console.warn(`[Aviso] Parallelum /references indisponível (${err.message}). Tentando endpoint direto da FIPE...`);
  }

  const directRefs = await httpJson(`${FIPE_DIRECT_BASE}/ConsultarTabelaDeReferencia`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Referer: "https://veiculos.fipe.org.br/",
      Origin: "https://veiculos.fipe.org.br"
    },
    body: JSON.stringify({})
  });

  if (!Array.isArray(directRefs) || directRefs.length === 0) {
    throw new Error("Nenhuma tabela de referência retornada pelas APIs da FIPE.");
  }

  return directRefs.map((r) => ({
    refCode: Number(r.Codigo),
    rawMes: r.Mes,
    ...parseReferenceMonth(r.Mes)
  }));
}

/**
 * Consulta os últimos 3 meses de um veículo via Parallelum v2 (/history).
 * Retorna um Map(yearMonth -> { refCode, monthLabel, price, priceFormatted }).
 */
async function fetchRecentViaParallelumV2(version, year, fuelCode) {
  const url = `${PARALLELUM_V2_BASE}/cars/${version.codigoFipe}/years/${year}-${fuelCode}/history`;
  const data = await httpJson(url, {
    method: "GET",
    headers: buildParallelumHeaders()
  });

  const byMonth = new Map();
  if (data && Array.isArray(data.priceHistory)) {
    for (const item of data.priceHistory) {
      const parsedMonth = parseReferenceMonth(item.month);
      const price = parseBrlValue(item.price);
      byMonth.set(parsedMonth.yearMonth, {
        yearMonth: parsedMonth.yearMonth,
        monthLabel: parsedMonth.label,
        refCode: Number(item.reference),
        price,
        priceFormatted: String(item.price).trim()
      });
    }
  }
  return byMonth;
}

/**
 * Fallback Parallelum v1 para o mês mais recente.
 */
async function fetchLatestViaParallelumV1(version, year, fuelCode) {
  const url = `${PARALLELUM_V1_BASE}/carros/marcas/25/modelos/${version.codigoModelo}/anos/${year}-${fuelCode}`;
  const data = await httpJson(url, {
    method: "GET",
    headers: buildParallelumHeaders()
  });

  const parsedMonth = parseReferenceMonth(data.MesReferencia);
  const price = parseBrlValue(data.Valor);
  return {
    yearMonth: parsedMonth.yearMonth,
    monthLabel: parsedMonth.label,
    price,
    priceFormatted: String(data.Valor).trim()
  };
}

/**
 * Consulta histórica profunda (>3 meses atrás) via endpoint direto da FIPE (requer IP não bloqueado pela Cloudflare).
 */
async function fetchHistoricalViaDirectFipe(catalog, ref, version, year) {
  const vFuel = version.codigoTipoCombustivel ?? catalog.fipeDefaults.codigoTipoCombustivel;
  const payload = {
    codigoTabelaReferencia: ref.refCode,
    codigoTipoVeiculo: catalog.fipeDefaults.codigoTipoVeiculo,
    codigoMarca: catalog.fipeDefaults.codigoMarca,
    codigoModelo: version.codigoModelo,
    ano: `${year}-${vFuel}`,
    codigoTipoCombustivel: vFuel,
    anoModelo: year,
    tipoVeiculo: catalog.fipeDefaults.tipoVeiculo,
    tipoConsulta: "tradicional"
  };

  const data = await httpJson(`${FIPE_DIRECT_BASE}/ConsultarValorComTodosParametros`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Referer: "https://veiculos.fipe.org.br/",
      Origin: "https://veiculos.fipe.org.br"
    },
    body: JSON.stringify(payload)
  });

  if (data && data.erro === "nadaencontrado") {
    return null;
  }

  return {
    yearMonth: ref.yearMonth,
    monthLabel: ref.label,
    refCode: ref.refCode,
    price: parseBrlValue(data.Valor),
    priceFormatted: String(data.Valor).trim()
  };
}

async function loadExistingHistory() {
  try {
    const raw = await fs.readFile(HISTORY_JSON_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.records)) {
      return parsed;
    }
  } catch {
    // Arquivo ainda não existe na primeira execução
  }
  return { updatedAt: null, latestYearMonth: null, latestRefCode: null, records: [] };
}

function buildCsv(records, versionMap) {
  const header = [
    "mes_referencia",
    "mes_rotulo",
    "tabela_fipe_id",
    "codigo_fipe",
    "versao_id",
    "versao",
    "cambio",
    "ano_modelo",
    "valor_brl",
    "valor_formatado"
  ].join(",");

  const lines = records.map((r) => {
    const v = versionMap.get(r.versionId);
    const cols = [
      r.yearMonth,
      r.monthLabel,
      r.refCode,
      r.codigoFipe,
      r.versionId,
      `"${(v?.shortName || r.versionId).replace(/"/g, '""')}"`,
      v?.transmission || "",
      r.year,
      r.price.toFixed(2),
      `"${r.priceFormatted.replace(/"/g, '""')}"`
    ];
    return cols.join(",");
  });

  return [header, ...lines].join("\n") + "\n";
}

async function saveOutputs({ catalog, recordMap, versionMap, versionByFipe, updatedAt, bumpHtmlCache }) {
  const sortedRecords = Array.from(recordMap.values()).sort((a, b) => {
    if (a.yearMonth !== b.yearMonth) return a.yearMonth.localeCompare(b.yearMonth);
    const orderA = (versionMap.get(a.versionId) || versionByFipe.get(a.codigoFipe))?.order ?? 99;
    const orderB = (versionMap.get(b.versionId) || versionByFipe.get(b.codigoFipe))?.order ?? 99;
    if (orderA !== orderB) return orderA - orderB;
    return a.year - b.year;
  });

  const months = Array.from(new Set(sortedRecords.map((r) => r.yearMonth))).sort();
  const latestYearMonth = months[months.length - 1] || null;
  const latestRecord = sortedRecords.filter((r) => r.yearMonth === latestYearMonth)[0] || null;

  const historyPayload = {
    project: catalog.project,
    generation: catalog.generation,
    updatedAt,
    latestYearMonth,
    latestRefCode: latestRecord?.refCode ?? null,
    totalMonths: months.length,
    totalRecords: sortedRecords.length,
    records: sortedRecords
  };

  let specs = null;
  try {
    specs = JSON.parse(await fs.readFile(SPECS_PATH, "utf8"));
  } catch {
    // Opcional caso specs_g10.json ainda não exista
  }

  let regionalMarket = null;
  try {
    regionalMarket = JSON.parse(await fs.readFile(REGIONAL_MARKET_PATH, "utf8"));
  } catch {
    // Opcional caso nenhuma coleta regional tenha sido executada ainda
  }

  const dashboardBundle = {
    meta: {
      project: catalog.project,
      generation: catalog.generation,
      excludedTrims: catalog.excludedTrims,
      updatedAt,
      latestYearMonth,
      latestRefCode: latestRecord?.refCode ?? null,
      totalMonths: months.length,
      totalRecords: sortedRecords.length
    },
    versions: catalog.versions,
    specs,
    regionalScopePhaseB: catalog.regionalScopePhaseB,
    regionalMarket,
    records: sortedRecords
  };

  await fs.mkdir(path.dirname(HISTORY_JSON_PATH), { recursive: true });
  await fs.mkdir(path.dirname(DOCS_JSON_PATH), { recursive: true });

  await fs.writeFile(HISTORY_JSON_PATH, JSON.stringify(historyPayload, null, 2) + "\n", "utf8");
  await fs.writeFile(HISTORY_CSV_PATH, buildCsv(sortedRecords, versionMap), "utf8");
  await fs.writeFile(DOCS_JSON_PATH, JSON.stringify(dashboardBundle, null, 2) + "\n", "utf8");
  await fs.writeFile(
    DOCS_JS_PATH,
    `window.CIVIC_TRACKER_DATA = ${JSON.stringify(dashboardBundle)};\n`,
    "utf8"
  );

  // Quando entra um mês novo, atualiza o parâmetro ?v= do data.js no index.html para evitar cache antigo no navegador
  if (bumpHtmlCache && latestYearMonth) {
    try {
      const html = await fs.readFile(DOCS_INDEX_HTML_PATH, "utf8");
      const updatedHtml = html.replace(
        /(\.\/data\.js)(?:\?v=[^"']*)?/g,
        `$1?v=${latestYearMonth}`
      );
      if (updatedHtml !== html) {
        await fs.writeFile(DOCS_INDEX_HTML_PATH, updatedHtml, "utf8");
      }
    } catch {
      // Ignora caso index.html não exista
    }
  }

  return { totalRecords: sortedRecords.length, totalMonths: months.length, latestYearMonth };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const catalog = JSON.parse(await fs.readFile(CATALOG_PATH, "utf8"));
  const existing = await loadExistingHistory();

  const versionMap = new Map(catalog.versions.map((v) => [v.id, v]));
  const versionByFipe = new Map(catalog.versions.map((v) => [v.codigoFipe, v]));
  const fuelCode = catalog.fipeDefaults.codigoTipoCombustivel;

  const recordMap = new Map();
  for (const rec of existing.records) {
    const key = `${rec.yearMonth}|${rec.codigoFipe}|${rec.year}`;
    recordMap.set(key, rec);
  }

  let addedOrUpdated = 0;

  if (!args.rebuildOnly) {
    console.log("Consultando tabelas de referência disponíveis na FIPE...");
    const allRefs = await fetchReferenceTables();
    const targetRefs = allRefs.slice(0, args.months);
    const recent3Set = new Set(allRefs.slice(0, 3).map((r) => r.yearMonth));

    // Identifica quais combinações (version, year) têm meses pendentes nos últimos 3 meses
    // e quais precisam de backfill histórico profundo (>3 meses atrás)
    const recentCarsNeeded = [];
    const deepTasksByRef = new Map();

    for (const version of catalog.versions) {
      for (const year of version.years) {
        const missingRecentRefs = [];
        for (const ref of targetRefs) {
          const key = `${ref.yearMonth}|${version.codigoFipe}|${year}`;
          if (!args.force && recordMap.has(key)) continue;

          if (recent3Set.has(ref.yearMonth)) {
            missingRecentRefs.push(ref);
          } else {
            if (!deepTasksByRef.has(ref.yearMonth)) {
              deepTasksByRef.set(ref.yearMonth, { ref, tasks: [] });
            }
            deepTasksByRef.get(ref.yearMonth).tasks.push({ version, year, key });
          }
        }
        if (missingRecentRefs.length > 0) {
          recentCarsNeeded.push({ version, year, missingRecentRefs });
        }
      }
    }

    const totalDeepTasks = Array.from(deepTasksByRef.values()).reduce(
      (acc, g) => acc + g.tasks.length,
      0
    );

    if (recentCarsNeeded.length === 0 && totalDeepTasks === 0) {
      console.log(
        `Nenhum registro pendente para os últimos ${args.months} mês(es) (última tabela FIPE: ${allRefs[0].yearMonth} / #${allRefs[0].refCode}). Base já está em dia (${recordMap.size} registros).`
      );
      const filesExist = await Promise.all([
        fs.access(HISTORY_JSON_PATH).then(() => true).catch(() => false),
        fs.access(HISTORY_CSV_PATH).then(() => true).catch(() => false),
        fs.access(DOCS_JSON_PATH).then(() => true).catch(() => false),
        fs.access(DOCS_JS_PATH).then(() => true).catch(() => false)
      ]);
      if (filesExist.every(Boolean)) {
        return;
      }
    }

    // 1) Coleta Cloud-Safe (Parallelum v2 /history -> fallback v1) para os meses recentes (1..3)
    if (recentCarsNeeded.length > 0) {
      console.log(
        `Coletando preços recentes para ${recentCarsNeeded.length} configuração(ões) via API Parallelum (compatível com GitHub Actions)...`
      );

      for (let i = 0; i < recentCarsNeeded.length; i++) {
        const { version, year, missingRecentRefs } = recentCarsNeeded[i];
        const vFuel = version.codigoTipoCombustivel ?? fuelCode;
        let historyByMonth = null;

        try {
          historyByMonth = await fetchRecentViaParallelumV2(version, year, vFuel);
        } catch (err) {
          console.warn(
            `  [Aviso] Parallelum v2 falhou para ${version.shortName} ${year} (${err.message}). Tentando fallback v1...`
          );
          const v1Latest = await fetchLatestViaParallelumV1(version, year, vFuel);
          const matchingRef = allRefs.find((r) => r.yearMonth === v1Latest.yearMonth);
          historyByMonth = new Map([
            [
              v1Latest.yearMonth,
              {
                ...v1Latest,
                refCode: matchingRef?.refCode ?? 0
              }
            ]
          ]);
        }

        for (const ref of missingRecentRefs) {
          const item = historyByMonth.get(ref.yearMonth);
          if (!item) {
            console.warn(
              `  [Aviso] Mês ${ref.yearMonth} ainda não retornado para ${version.shortName} ${year}.`
            );
            continue;
          }

          const key = `${ref.yearMonth}|${version.codigoFipe}|${year}`;
          const record = {
            yearMonth: item.yearMonth,
            monthLabel: item.monthLabel,
            refCode: item.refCode || ref.refCode,
            versionId: version.id,
            codigoFipe: version.codigoFipe,
            year,
            price: item.price,
            priceFormatted: item.priceFormatted
          };

          const prev = recordMap.get(key);
          if (!prev || prev.price !== record.price || prev.refCode !== record.refCode) {
            recordMap.set(key, record);
            addedOrUpdated++;
          }
        }

        await sleep(args.delayMs);
      }
    }

    // 2) Coleta histórica profunda (>3 meses atrás) via endpoint direto FIPE (uso local)
    if (totalDeepTasks > 0) {
      const deepGroups = Array.from(deepTasksByRef.values()).sort((a, b) =>
        a.ref.yearMonth.localeCompare(b.ref.yearMonth)
      );
      const localDelay = Math.max(args.delayMs, 1350);
      console.log(
        `Coletando ${totalDeepTasks} registro(s) históricos antigos em ${deepGroups.length} mês(es) via endpoint direto da FIPE (intervalo=${localDelay}ms)...`
      );

      let completed = 0;
      for (let mIdx = 0; mIdx < deepGroups.length; mIdx++) {
        const { ref, tasks } = deepGroups[mIdx];
        let monthChanges = 0;

        for (const { version, year, key } of tasks) {
          try {
            const item = await fetchHistoricalViaDirectFipe(catalog, ref, version, year);
            completed++;
            if (item) {
              const record = {
                yearMonth: item.yearMonth,
                monthLabel: item.monthLabel,
                refCode: item.refCode,
                versionId: version.id,
                codigoFipe: version.codigoFipe,
                year,
                price: item.price,
                priceFormatted: item.priceFormatted
              };
              const prev = recordMap.get(key);
              if (!prev || prev.price !== record.price || prev.refCode !== record.refCode) {
                recordMap.set(key, record);
                addedOrUpdated++;
                monthChanges++;
              }
            }
          } catch (err) {
            if (err.status === 403) {
              throw new Error(
                "O servidor direto veiculos.fipe.org.br bloqueou o IP atual (Cloudflare 403) para histórico >3 meses. Execute backfills longos (--months 24) na sua máquina local; atualizações mensais (1 a 3 meses) funcionam normalmente no GitHub Actions."
              );
            }
            throw err;
          }
          await sleep(localDelay);
        }

        if (monthChanges > 0) {
          await saveOutputs({
            catalog,
            recordMap,
            versionMap,
            versionByFipe,
            updatedAt: new Date().toISOString(),
            bumpHtmlCache: false
          });
        }
        console.log(
          `  [${mIdx + 1}/${deepGroups.length}] Mês ${ref.yearMonth} salvo (${completed}/${totalDeepTasks}).`
        );
      }
    }
  }

  const updatedAt =
    addedOrUpdated > 0 || !existing.updatedAt ? new Date().toISOString() : existing.updatedAt;

  const summary = await saveOutputs({
    catalog,
    recordMap,
    versionMap,
    versionByFipe,
    updatedAt,
    bumpHtmlCache: addedOrUpdated > 0
  });

  console.log(
    `Concluído! ${addedOrUpdated} novo(s)/atualizado(s). Total na base: ${summary.totalRecords} registros em ${summary.totalMonths} meses (último: ${summary.latestYearMonth}).`
  );
}

main().catch((err) => {
  console.error("Erro fatal na coleta FIPE:", err);
  process.exit(1);
});
