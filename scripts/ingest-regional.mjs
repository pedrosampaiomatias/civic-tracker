#!/usr/bin/env node
/**
 * Processador Sob Demanda de Anúncios Regionais (PB / PE) — Honda Civic G10
 * Higieniza, classifica versões, filtra pelos 3 polos (João Pessoa, Campina Grande e Recife),
 * cruza com a Tabela FIPE vigente, deduplica veículos repetidos e grava snapshot histórico.
 *
 * Uso:
 *   node scripts/ingest-regional.mjs [caminho-json-bruto]
 *   (Padrão: data/regional_raw_latest.json)
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const CATALOG_PATH = path.join(ROOT_DIR, "config", "catalog.json");
const FIPE_HISTORY_PATH = path.join(ROOT_DIR, "data", "fipe_history.json");
const REGIONAL_MARKET_PATH = path.join(ROOT_DIR, "data", "regional_market.json");
const DEFAULT_RAW_PATH = path.join(ROOT_DIR, "data", "regional_raw_latest.json");

function normalizeText(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return Number((sorted[base] + rest * (sorted[base + 1] - sorted[base])).toFixed(2));
  }
  return Number(sorted[base].toFixed(2));
}

function classifyHub(city, uf, regions) {
  const normCity = normalizeText(city);
  const normUf = String(uf || "").toUpperCase().trim();
  if (!normCity) return null;

  for (const reg of regions) {
    if (normUf && reg.state !== normUf) continue;
    for (const muni of reg.municipalities) {
      if (normalizeText(muni) === normCity) {
        return { hubId: reg.id, hubName: reg.hub, state: reg.state };
      }
    }
  }
  return null;
}

function classifyVersion(ad, versionMap) {
  const combined = normalizeText(`${ad.vehicle_model || ""} ${ad.title || ""}`);
  const gearbox = normalizeText(ad.gearbox || "");

  // Descarta versões antigas G9 (LXR, EXR, LXS) caso apareçam em ano de transição
  if (/\b(exr|lxr|lxs|exs|lxl)\b/.test(combined)) {
    return null;
  }

  let versionId = null;
  if (/\btouring\b/.test(combined) || /1[.,]5\s*turbo/.test(combined)) {
    versionId = "touring-cvt";
  } else if (/\bexl\b/.test(combined) || /\bex-l\b/.test(combined)) {
    versionId = "exl-cvt";
  } else if (/\bex\b/.test(combined)) {
    versionId = "ex-cvt";
  } else if (/\blx\b/.test(combined)) {
    versionId = "lx-cvt";
  } else if (/\bsport\b/.test(combined)) {
    const isManual =
      /manual|mec/.test(gearbox) || /\b(mec|mec\.|manual|mt)\b/.test(combined);
    versionId = isManual ? "sport-mt" : "sport-cvt";
  }

  if (!versionId) return null;
  const v = versionMap.get(versionId);
  if (!v || !v.years.includes(Number(ad.year))) {
    return null;
  }
  return v;
}

async function loadExistingRegionalMarket() {
  try {
    const raw = await fs.readFile(REGIONAL_MARKET_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.snapshots)) {
      return parsed;
    }
  } catch {
    // Primeiro snapshot regional
  }
  return { snapshots: [] };
}

async function main() {
  const inputPath = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : DEFAULT_RAW_PATH;

  const catalog = JSON.parse(await fs.readFile(CATALOG_PATH, "utf8"));
  const fipeHistory = JSON.parse(await fs.readFile(FIPE_HISTORY_PATH, "utf8"));
  const rawPayload = JSON.parse(await fs.readFile(inputPath, "utf8"));
  const existingRegional = await loadExistingRegionalMarket();

  const rawAds = Array.isArray(rawPayload) ? rawPayload : rawPayload.ads || [];
  const capturedAt = rawPayload.capturedAt || new Date().toISOString();
  const snapshotDate = capturedAt.slice(0, 10);
  const sourceName = rawPayload.source || "OLX";

  const scope = catalog.regionalScopePhaseB;
  const maxKm = scope.maxKm ?? 100000;
  const minValidKm = scope.minValidKm ?? 3000;
  const minFipeRatio = scope.minFipeRatio ?? 0.65;
  const maxFipeRatio = scope.maxFipeRatio ?? 1.45;
  const excludeTokens = (scope.excludeListingKeywords || []).map(normalizeText);

  const versionMap = new Map(catalog.versions.map((v) => [v.id, v]));
  const latestFipeMonth = fipeHistory.latestYearMonth;
  const fipePriceMap = new Map();
  for (const r of fipeHistory.records) {
    if (r.yearMonth === latestFipeMonth) {
      fipePriceMap.set(`${r.versionId}|${r.year}`, r.price);
    }
  }

  const stats = {
    rawInput: rawAds.length,
    rejectedOutOfHub: 0,
    rejectedKeyword: 0,
    rejectedVersionOrYear: 0,
    rejectedKm: 0,
    rejectedFipeOutlier: 0,
    deduplicatedSameVehicle: 0,
    accepted: 0
  };

  const byAdId = new Map();
  for (const ad of rawAds) {
    const adId = String(ad.id || ad.url || "");
    if (!adId || byAdId.has(adId)) continue;
    byAdId.set(adId, ad);
  }

  const candidates = [];
  for (const ad of byAdId.values()) {
    const hub = classifyHub(ad.city, ad.uf, scope.regions);
    if (!hub) {
      stats.rejectedOutOfHub++;
      continue;
    }

    const fullText = normalizeText(`${ad.title || ""} ${ad.vehicle_model || ""}`);
    const hasExcluded = excludeTokens.some((kw) => {
      if (kw.length <= 3) {
        return new RegExp(`\\b${kw}\\b`).test(fullText);
      }
      return fullText.includes(kw);
    });
    if (hasExcluded) {
      stats.rejectedKeyword++;
      continue;
    }

    const year = Number(ad.year);
    const version = classifyVersion(ad, versionMap);
    if (!version) {
      stats.rejectedVersionOrYear++;
      continue;
    }

    const km = Number(ad.km);
    if (!Number.isFinite(km) || km < minValidKm || km > maxKm) {
      stats.rejectedKm++;
      continue;
    }

    const price = Number(ad.price);
    const fipePrice = fipePriceMap.get(`${version.id}|${year}`);
    if (!Number.isFinite(price) || !fipePrice) {
      stats.rejectedFipeOutlier++;
      continue;
    }

    const ratio = price / fipePrice;
    if (ratio < minFipeRatio || ratio > maxFipeRatio) {
      stats.rejectedFipeOutlier++;
      continue;
    }

    const diffBrl = Math.round(price - fipePrice);
    const diffPct = Number((((price - fipePrice) / fipePrice) * 100).toFixed(2));

    candidates.push({
      id: String(ad.id),
      source: ad.source || sourceName,
      hubId: hub.hubId,
      hubName: hub.hubName,
      city: String(ad.city).trim(),
      neighbourhood: String(ad.neighbourhood || "").trim(),
      uf: hub.state,
      versionId: version.id,
      versionName: version.shortName,
      year,
      km: Math.round(km),
      price: Math.round(price),
      fipePrice: Math.round(fipePrice),
      diffBrl,
      diffPct,
      title: String(ad.title || `${version.shortName} ${year}`).trim(),
      url: String(ad.url || "").trim()
    });
  }

  // Deduplica anúncios duplicados do mesmo veículo físico (mesma versão, ano, cidade, bairro e km exata)
  const dedupedMap = new Map();
  for (const item of candidates) {
    const fingerprint = item.neighbourhood
      ? `fp|${item.versionId}|${item.year}|${normalizeText(item.city)}|${normalizeText(item.neighbourhood)}|${item.km}`
      : `id|${item.id}`;
    const prev = dedupedMap.get(fingerprint);
    if (!prev) {
      dedupedMap.set(fingerprint, item);
    } else {
      stats.deduplicatedSameVehicle++;
      if (item.price < prev.price) {
        dedupedMap.set(fingerprint, item);
      }
    }
  }

  // Rastreia histórico individual de preços por ID de anúncio entre coletas distintas
  const priceTracker = { ...(existingRegional.priceTracker || {}) };
  if (Array.isArray(existingRegional.activeListings) && existingRegional.latestDate) {
    for (const prevAd of existingRegional.activeListings) {
      if (!priceTracker[prevAd.id]) {
        priceTracker[prevAd.id] = {
          firstSeenDate: existingRegional.latestDate,
          firstPrice: prevAd.price,
          lastSeenDate: existingRegional.latestDate,
          lastPrice: prevAd.price
        };
      }
    }
  }

  const activeListings = Array.from(dedupedMap.values())
    .map((item) => {
      const tracked = priceTracker[item.id];
      let firstSeenDate = snapshotDate;
      let firstPrice = item.price;
      let priceChangeBrl = 0;

      if (tracked) {
        firstSeenDate = tracked.firstSeenDate || snapshotDate;
        firstPrice = tracked.firstPrice ?? item.price;
        if (firstSeenDate !== snapshotDate) {
          priceChangeBrl = Math.round(item.price - firstPrice);
        }
      }

      priceTracker[item.id] = {
        firstSeenDate,
        firstPrice,
        lastSeenDate: snapshotDate,
        lastPrice: item.price
      };

      return {
        ...item,
        firstSeenDate,
        firstPrice,
        priceChangeBrl
      };
    })
    .sort((a, b) => {
      if (a.diffPct !== b.diffPct) return a.diffPct - b.diffPct;
      return a.km - b.km;
    });

  stats.accepted = activeListings.length;

  const allDiffPcts = activeListings.map((l) => l.diffPct);
  const allPrices = activeListings.map((l) => l.price);
  const allKms = activeListings.map((l) => l.km);

  const byHub = {};
  for (const reg of scope.regions) {
    const sub = activeListings.filter((l) => l.hubId === reg.id);
    byHub[reg.id] = {
      hubName: reg.hub,
      state: reg.state,
      count: sub.length,
      medianPrice: sub.length ? Math.round(quantile(sub.map((x) => x.price), 0.5)) : null,
      medianKm: sub.length ? Math.round(quantile(sub.map((x) => x.km), 0.5)) : null,
      medianDiffPct: sub.length ? quantile(sub.map((x) => x.diffPct), 0.5) : null,
      bestDiffPct: sub.length ? Math.min(...sub.map((x) => x.diffPct)) : null
    };
  }

  const byVersion = {};
  for (const v of catalog.versions) {
    const sub = activeListings.filter((l) => l.versionId === v.id);
    byVersion[v.id] = {
      shortName: v.shortName,
      count: sub.length,
      medianPrice: sub.length ? Math.round(quantile(sub.map((x) => x.price), 0.5)) : null,
      medianKm: sub.length ? Math.round(quantile(sub.map((x) => x.km), 0.5)) : null,
      medianDiffPct: sub.length ? quantile(sub.map((x) => x.diffPct), 0.5) : null
    };
  }

  const snapshotEntry = {
    date: snapshotDate,
    capturedAt,
    source: sourceName,
    fipeRefMonth: latestFipeMonth,
    totalAds: activeListings.length,
    medianPrice: allPrices.length ? Math.round(quantile(allPrices, 0.5)) : null,
    medianKm: allKms.length ? Math.round(quantile(allKms, 0.5)) : null,
    medianDiffPct: quantile(allDiffPcts, 0.5),
    p25DiffPct: quantile(allDiffPcts, 0.25),
    p75DiffPct: quantile(allDiffPcts, 0.75),
    bestDealPct: allDiffPcts.length ? Math.min(...allDiffPcts) : null,
    byHub,
    byVersion
  };

  const snapMap = new Map(existingRegional.snapshots.map((s) => [s.date, s]));
  snapMap.set(snapshotDate, snapshotEntry);
  const snapshots = Array.from(snapMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const regionalPayload = {
    updatedAt: capturedAt,
    latestDate: snapshotDate,
    fipeRefMonth: latestFipeMonth,
    maxKm,
    corridorName: scope.corridorName,
    ingestionStats: stats,
    summary: snapshotEntry,
    activeListings,
    snapshots,
    priceTracker
  };

  await fs.writeFile(REGIONAL_MARKET_PATH, JSON.stringify(regionalPayload, null, 2) + "\n", "utf8");

  console.log("Resumo da Higienização Regional:");
  console.log(`  Entrada única: ${byAdId.size} anúncio(s)`);
  console.log(`  Fora dos polos monitorados (JP / CG / Recife / Juazeiro): -${stats.rejectedOutOfHub}`);
  console.log(`  Filtro palavras-chave (blindado/leilão/Si): -${stats.rejectedKeyword}`);
  console.log(`  Versão/Ano fora do G10: -${stats.rejectedVersionOrYear}`);
  console.log(`  Km inválida ou > ${maxKm} km: -${stats.rejectedKm}`);
  console.log(`  Preço outlier (<65% ou >145% FIPE): -${stats.rejectedFipeOutlier}`);
  console.log(`  Duplicatas do mesmo veículo físico: -${stats.deduplicatedSameVehicle}`);
  console.log(`  => Anúncios válidos aceitos: ${stats.accepted}`);
  console.log(
    `  => Mediana vs. FIPE (${latestFipeMonth}): ${snapshotEntry.medianDiffPct}% | Km Mediana: ${snapshotEntry.medianKm} km`
  );

  // Regera docs/data.json e docs/data.js automaticamente
  execFileSync(process.execPath, [path.join(__dirname, "fetch-fipe.mjs"), "--rebuild-only"], {
    cwd: ROOT_DIR,
    stdio: "inherit"
  });

  // Atualiza cache-busting do data.js no docs/index.html para a data da coleta regional
  try {
    const indexHtmlPath = path.join(ROOT_DIR, "docs", "index.html");
    const html = await fs.readFile(indexHtmlPath, "utf8");
    const updatedHtml = html.replace(/(\.\/data\.js)(?:\?v=[^"']*)?/g, `$1?v=${snapshotDate}`);
    if (updatedHtml !== html) {
      await fs.writeFile(indexHtmlPath, updatedHtml, "utf8");
    }
  } catch {
    // Ignora se index.html não existir
  }
}

main().catch((err) => {
  console.error("Erro ao processar anúncios regionais:", err);
  process.exit(1);
});
