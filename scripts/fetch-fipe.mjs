#!/usr/bin/env node
/**
 * Coletor oficial Tabela FIPE — Honda Civic G10
 * Zero dependências externas (Node.js 20+ nativo).
 *
 * Exemplos:
 *   node scripts/fetch-fipe.mjs                 # Coleta a tabela mais recente (20 consultas, ~27s)
 *   node scripts/fetch-fipe.mjs --months 24     # Preenche os últimos 24 meses com checkpoint por mês
 *   node scripts/fetch-fipe.mjs --rebuild-only  # Regera CSV e bundle do dashboard sem consultar a rede
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const CATALOG_PATH = path.join(ROOT_DIR, "config", "catalog.json");
const SPECS_PATH = path.join(ROOT_DIR, "config", "specs_g10.json");
const HISTORY_JSON_PATH = path.join(ROOT_DIR, "data", "fipe_history.json");
const HISTORY_CSV_PATH = path.join(ROOT_DIR, "data", "fipe_history.csv");
const DOCS_JSON_PATH = path.join(ROOT_DIR, "docs", "data.json");
const DOCS_JS_PATH = path.join(ROOT_DIR, "docs", "data.js");

const FIPE_BASE_URL = "https://veiculos.fipe.org.br/api/veiculos";
const FIPE_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json",
  Referer: "https://veiculos.fipe.org.br/",
  Origin: "https://veiculos.fipe.org.br",
  "User-Agent": "Mozilla/5.0 (compatible; CivicG10PriceTracker/1.0)"
};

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
  // Pacing padrão: 1 requisição por vez a cada 1400ms (~42 req/min) para respeitar o rate-limit da FIPE/Cloudflare
  const args = { months: 1, force: false, rebuildOnly: false, delayMs: 1400 };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--months" && argv[i + 1]) {
      args.months = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
    } else if (token === "--delay" && argv[i + 1]) {
      args.delayMs = Math.max(300, Number.parseInt(argv[++i], 10) || 1400);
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

async function fipePost(endpoint, payload = {}, retries = 6) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(`${FIPE_BASE_URL}/${endpoint}`, {
        method: "POST",
        headers: FIPE_HEADERS,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timer);

      if (response.status === 429) {
        const retryAfterSec = Number.parseInt(response.headers.get("retry-after") || "", 10);
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? retryAfterSec * 1000
          : 35000 + attempt * 15000;
        console.warn(`  [Rate Limit 429] Aguardando ${Math.round(waitMs / 1000)}s antes de tentar novamente (tentativa ${attempt}/${retries})...`);
        await sleep(waitMs);
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const data = await response.json();
      if (data && data.erro && data.erro !== "nadaencontrado") {
        throw new Error(`Erro FIPE: ${data.erro}`);
      }
      return data;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt < retries) {
        const backoff = 2000 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 500);
        console.warn(`  [Retry ${attempt}/${retries}] ${err.message} — aguardando ${Math.round(backoff / 1000)}s...`);
        await sleep(backoff);
      }
    }
  }
  throw lastErr || new Error("Falha após múltiplas tentativas na API da FIPE.");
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

async function saveOutputs({ catalog, recordMap, versionMap, versionByFipe, updatedAt }) {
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

  return { totalRecords: sortedRecords.length, totalMonths: months.length, latestYearMonth };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const catalog = JSON.parse(await fs.readFile(CATALOG_PATH, "utf8"));
  const existing = await loadExistingHistory();

  const versionMap = new Map(catalog.versions.map((v) => [v.id, v]));
  const versionByFipe = new Map(catalog.versions.map((v) => [v.codigoFipe, v]));

  const recordMap = new Map();
  for (const rec of existing.records) {
    const key = `${rec.yearMonth}|${rec.codigoFipe}|${rec.year}`;
    recordMap.set(key, rec);
  }

  let addedOrUpdated = 0;

  if (!args.rebuildOnly) {
    console.log("Consultando tabelas de referência disponíveis na FIPE...");
    const allRefs = await fipePost("ConsultarTabelaDeReferencia", {});
    if (!Array.isArray(allRefs) || allRefs.length === 0) {
      throw new Error("Nenhuma tabela de referência retornada pela API da FIPE.");
    }

    const targetRefs = allRefs.slice(0, args.months).map((r) => ({
      refCode: Number(r.Codigo),
      rawMes: r.Mes,
      ...parseReferenceMonth(r.Mes)
    }));

    // Agrupa tarefas por mês (mais antigo -> mais recente) para salvar checkpoint a cada mês concluído
    const refsChronological = [...targetRefs].reverse();
    const pendingByRef = [];

    for (const ref of refsChronological) {
      const monthTasks = [];
      for (const version of catalog.versions) {
        for (const year of version.years) {
          const key = `${ref.yearMonth}|${version.codigoFipe}|${year}`;
          if (!args.force && recordMap.has(key)) {
            continue;
          }
          monthTasks.push({ ref, version, year, key });
        }
      }
      if (monthTasks.length > 0) {
        pendingByRef.push({ ref, monthTasks });
      }
    }

    const totalPending = pendingByRef.reduce((acc, g) => acc + g.monthTasks.length, 0);

    if (totalPending === 0) {
      console.log(
        `Nenhum registro pendente para os últimos ${args.months} mês(es). Base já está em dia (${recordMap.size} registros).`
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
    } else {
      console.log(
        `Coletando ${totalPending} registro(s) em ${pendingByRef.length} mês(es) (intervalo=${args.delayMs}ms com checkpoint automático)...`
      );

      let completed = 0;
      for (let mIdx = 0; mIdx < pendingByRef.length; mIdx++) {
        const { ref, monthTasks } = pendingByRef[mIdx];
        let monthChanges = 0;

        for (const task of monthTasks) {
          const { version, year, key } = task;
          const payload = {
            codigoTabelaReferencia: ref.refCode,
            codigoTipoVeiculo: catalog.fipeDefaults.codigoTipoVeiculo,
            codigoMarca: catalog.fipeDefaults.codigoMarca,
            codigoModelo: version.codigoModelo,
            ano: `${year}-${catalog.fipeDefaults.codigoTipoCombustivel}`,
            codigoTipoCombustivel: catalog.fipeDefaults.codigoTipoCombustivel,
            anoModelo: year,
            tipoVeiculo: catalog.fipeDefaults.tipoVeiculo,
            tipoConsulta: "tradicional"
          };

          const data = await fipePost("ConsultarValorComTodosParametros", payload);
          completed++;

          if (data && data.erro === "nadaencontrado") {
            console.warn(
              `[Aviso] Não encontrado na tabela ${ref.refCode} (${ref.yearMonth}): ${version.shortName} ${year}`
            );
          } else {
            const price = parseBrlValue(data.Valor);
            const record = {
              yearMonth: ref.yearMonth,
              monthLabel: ref.label,
              refCode: ref.refCode,
              versionId: version.id,
              codigoFipe: version.codigoFipe,
              year,
              price,
              priceFormatted: String(data.Valor).trim()
            };

            const prev = recordMap.get(key);
            if (!prev || prev.price !== record.price || prev.refCode !== record.refCode) {
              recordMap.set(key, record);
              addedOrUpdated++;
              monthChanges++;
            }
          }

          await sleep(args.delayMs);
        }

        // Salva checkpoint ao final de cada mês
        if (monthChanges > 0) {
          await saveOutputs({
            catalog,
            recordMap,
            versionMap,
            versionByFipe,
            updatedAt: new Date().toISOString()
          });
        }
        console.log(
          `  [${mIdx + 1}/${pendingByRef.length}] Mês ${ref.yearMonth} (tabela ${ref.refCode}) salvo — ${completed}/${totalPending} concluídos.`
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
    updatedAt
  });

  console.log(
    `Concluído! ${addedOrUpdated} novo(s)/atualizado(s). Total na base: ${summary.totalRecords} registros em ${summary.totalMonths} meses (último: ${summary.latestYearMonth}).`
  );
}

main().catch((err) => {
  console.error("Erro fatal na coleta FIPE:", err);
  process.exit(1);
});
