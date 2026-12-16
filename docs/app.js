(function () {
  "use strict";

  const ALL_YEARS = [2017, 2018, 2019, 2020, 2021];
  const SHORT_MONTHS_PT = [
    "Jan",
    "Fev",
    "Mar",
    "Abr",
    "Mai",
    "Jun",
    "Jul",
    "Ago",
    "Set",
    "Out",
    "Nov",
    "Dez"
  ];
  const FORECAST_HORIZON = 12;

  const YEAR_DASH_PATTERNS = {
    2021: [],
    2020: [6, 3],
    2019: [3, 3],
    2018: [8, 3, 2, 3],
    2017: [2, 2]
  };

  const brlFmt = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
    maximumFractionDigits: 0
  });

  const pctFmt = new Intl.NumberFormat("pt-BR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    signDisplay: "always"
  });

  const state = {
    data: null,
    selectedVersions: new Set(),
    selectedYears: new Set(ALL_YEARS),
    windowMonths: 24,
    metric: "brl",
    showProjection: true,
    sortKey: "currentPrice",
    sortDir: "asc",
    chart: null,
    // Guide & Comparator state (inicia desabilitado/recolhido por padrão)
    guideEnabled: false,
    guideTab: "timeline",
    timelineScope: "all",
    compareA: "ex-cvt:2020",
    compareB: "exl-cvt:2020",
    nextClickSlot: "A"
  };

  function hexToRgba(hex, alpha) {
    const clean = String(hex || "#38bdf8").replace("#", "");
    const bigint = Number.parseInt(clean, 16);
    const r = (bigint >> 16) & 255;
    const g = (bigint >> 8) & 255;
    const b = bigint & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function addMonths(yearMonth, plus) {
    const [yStr, mStr] = yearMonth.split("-");
    const totalMonths = Number(yStr) * 12 + (Number(mStr) - 1) + plus;
    const yr = Math.floor(totalMonths / 12);
    const moIdx = totalMonths % 12;
    const moNum = String(moIdx + 1).padStart(2, "0");
    return {
      yearMonth: `${yr}-${moNum}`,
      label: `${SHORT_MONTHS_PT[moIdx]}/${String(yr).slice(2)}`
    };
  }

  /**
   * Modelo de projeção 12 meses (Damped EWMA + Drift Sazonal 12M):
   * - g12: taxa mensal logarítmica dos últimos 12 meses completos (neutra à sazonalidade de virada de ano/IPVA)
   * - ewma: momento recente ponderado exponencialmente (meia-vida = 5 meses)
   * - amortecimento phi = 0.82 ao longo do horizonte h = 1..12 convergindo para g12
   * - banda de incerteza ±1σ baseada na volatilidade mensal histórica da própria série
   */
  function computeSeriesForecast(seriesMap, sortedMonths, horizon = FORECAST_HORIZON) {
    const prices = [];
    for (const m of sortedMonths) {
      const rec = seriesMap.get(m);
      if (rec && Number.isFinite(rec.price)) {
        prices.push(rec.price);
      }
    }
    const n = prices.length;
    if (n < 4) return null;

    const lastPrice = prices[n - 1];
    const latestMonth = sortedMonths[sortedMonths.length - 1];

    const rets = [];
    for (let i = 1; i < n; i++) {
      rets.push(Math.log(prices[i] / prices[i - 1]));
    }

    const lookback12 = Math.min(12, n - 1);
    const g12 = Math.log(lastPrice / prices[n - 1 - lookback12]) / lookback12;

    const alpha = 1 - Math.exp(-Math.LN2 / 5);
    let ewma = rets[0];
    for (let i = 1; i < rets.length; i++) {
      ewma = alpha * rets[i] + (1 - alpha) * ewma;
    }

    const meanR = rets.reduce((acc, v) => acc + v, 0) / rets.length;
    const variance =
      rets.length > 1
        ? rets.reduce((acc, v) => acc + Math.pow(v - meanR, 2), 0) / (rets.length - 1)
        : 0;
    const sd = Math.sqrt(variance);

    const phi = 0.82;
    let cumLog = 0;
    const points = [];

    for (let h = 1; h <= horizon; h++) {
      cumLog += g12 + Math.pow(phi, h) * (ewma - g12);
      const target = addMonths(latestMonth, h);
      const projPrice = Math.round(lastPrice * Math.exp(cumLog));
      const band = sd * Math.sqrt(h);
      const low = Math.round(lastPrice * Math.exp(cumLog - band));
      const high = Math.round(lastPrice * Math.exp(cumLog + band));
      const diffFromCurrent = projPrice - lastPrice;
      const pctFromCurrent = (diffFromCurrent / lastPrice) * 100;

      points.push({
        horizon: h,
        yearMonth: target.yearMonth,
        monthLabel: target.label,
        price: projPrice,
        low,
        high,
        diffFromCurrent,
        pctFromCurrent
      });
    }

    return {
      basePrice: lastPrice,
      points,
      end: points[points.length - 1]
    };
  }

  async function loadData() {
    if (window.CIVIC_TRACKER_DATA) {
      return window.CIVIC_TRACKER_DATA;
    }
    const resp = await fetch("./data.json");
    if (!resp.ok) {
      throw new Error("Não foi possível carregar data.json");
    }
    return resp.json();
  }

  function formatDeltaBadge(pct, diffBrl) {
    if (pct === null || pct === undefined || Number.isNaN(pct)) {
      return '<span class="delta-badge delta-flat">—</span>';
    }
    const cls = pct < -0.05 ? "delta-down" : pct > 0.05 ? "delta-up" : "delta-flat";
    const arrow = pct < -0.05 ? "▼ " : pct > 0.05 ? "▲ " : "";
    const title = diffBrl !== undefined && diffBrl !== null ? ` title="${brlFmt.format(diffBrl)}"` : "";
    return `<span class="delta-badge ${cls}"${title}>${arrow}${pctFmt.format(pct)}%</span>`;
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function buildIndex(data) {
    const months = Array.from(new Set(data.records.map((r) => r.yearMonth))).sort();
    const monthLabels = new Map();
    const bySeries = new Map();
    const forecasts = new Map();
    const versionMap = new Map(data.versions.map((v) => [v.id, v]));

    for (const r of data.records) {
      monthLabels.set(r.yearMonth, r.monthLabel);
      const sKey = `${r.versionId}|${r.year}`;
      if (!bySeries.has(sKey)) bySeries.set(sKey, new Map());
      bySeries.get(sKey).set(r.yearMonth, r);
    }

    const latestMonth = months[months.length - 1];
    const futureMonths = [];
    if (latestMonth) {
      for (let h = 1; h <= FORECAST_HORIZON; h++) {
        futureMonths.push(addMonths(latestMonth, h));
      }
    }

    for (const [sKey, sMap] of bySeries.entries()) {
      const fc = computeSeriesForecast(sMap, months, FORECAST_HORIZON);
      if (fc) forecasts.set(sKey, fc);
    }

    return { months, monthLabels, bySeries, forecasts, futureMonths, versionMap };
  }

  function getOffsetMonth(months, offsetFromEnd) {
    const idx = months.length - 1 - offsetFromEnd;
    return idx >= 0 ? months[idx] : months[0] || null;
  }

  function computeChange(seriesMap, latestMonth, pastMonth) {
    if (!seriesMap || !latestMonth || !pastMonth) return { pct: null, diff: null };
    const cur = seriesMap.get(latestMonth);
    const prev = seriesMap.get(pastMonth);
    if (!cur || !prev || !prev.price) return { pct: null, diff: null };
    const diff = cur.price - prev.price;
    const pct = (diff / prev.price) * 100;
    return { pct, diff };
  }

  function matchesFeaturePattern(pattern, versionId, year) {
    const [vPart, yPart] = pattern.split(":");
    if (vPart !== "*" && vPart !== versionId) return false;
    if (yPart === "*") return true;
    if (yPart.includes("-")) {
      const [start, end] = yPart.split("-").map(Number);
      return year >= start && year <= end;
    }
    return Number(yPart) === year;
  }

  function resolveCarFeature(feature, versionId, year) {
    for (const tier of feature.tiers) {
      if (tier.match.some((pat) => matchesFeaturePattern(pat, versionId, year))) {
        return tier;
      }
    }
    return { rank: 0, label: "—" };
  }

  function renderHeader(data, index) {
    const latestMonth = index.months[index.months.length - 1];
    const latestLabel = index.monthLabels.get(latestMonth) || latestMonth || "—";
    const refCode = data.meta.latestRefCode ? ` • Tabela ${data.meta.latestRefCode}` : "";
    document.getElementById("pill-ref").textContent = `Referência FIPE: ${latestLabel}${refCode}`;

    if (data.meta.updatedAt) {
      const dt = new Date(data.meta.updatedAt);
      document.getElementById("pill-updated").textContent =
        "Atualizado em " +
        dt.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
    }

    if (index.futureMonths.length > 0) {
      const endTarget = index.futureMonths[index.futureMonths.length - 1];
      const thProj = document.getElementById("th-proj-price");
      if (thProj) thProj.textContent = `Proj. ${endTarget.label}`;
    }

    const phaseB = data.regionalScopePhaseB;
    if (phaseB && Array.isArray(phaseB.regions)) {
      const hubsContainer = document.getElementById("phase-b-hubs");
      hubsContainer.innerHTML = phaseB.regions
        .map((r) => `<span class="pill">${r.hub} (${r.state})</span>`)
        .join("");
    }
  }

  function renderFilterControls(data) {
    const vContainer = document.getElementById("version-filters");
    const existingLabel = vContainer.querySelector(".filter-label");
    vContainer.innerHTML = "";
    vContainer.appendChild(existingLabel);

    for (const v of data.versions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip" + (state.selectedVersions.has(v.id) ? " active" : "");
      btn.innerHTML = `<span class="chip-dot" style="background:${v.color}"></span>${v.shortName}`;
      btn.addEventListener("click", () => {
        if (state.selectedVersions.has(v.id)) {
          if (state.selectedVersions.size > 1) state.selectedVersions.delete(v.id);
        } else {
          state.selectedVersions.add(v.id);
        }
        syncFilterUI();
        renderAll();
      });
      btn.dataset.versionId = v.id;
      vContainer.appendChild(btn);
    }

    const yContainer = document.getElementById("year-filters");
    const yLabel = yContainer.querySelector(".filter-label");
    yContainer.innerHTML = "";
    yContainer.appendChild(yLabel);

    for (const yr of ALL_YEARS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip" + (state.selectedYears.has(yr) ? " active" : "");
      btn.textContent = String(yr);
      btn.dataset.year = String(yr);
      btn.addEventListener("click", () => {
        if (state.selectedYears.has(yr)) {
          if (state.selectedYears.size > 1) state.selectedYears.delete(yr);
        } else {
          state.selectedYears.add(yr);
        }
        syncFilterUI();
        renderAll();
      });
      yContainer.appendChild(btn);
    }

    const allYearsBtn = document.createElement("button");
    allYearsBtn.type = "button";
    allYearsBtn.className = "chip chip-mini";
    allYearsBtn.textContent = "Todos (17–21)";
    allYearsBtn.addEventListener("click", () => {
      ALL_YEARS.forEach((y) => state.selectedYears.add(y));
      syncFilterUI();
      renderAll();
    });
    yContainer.appendChild(allYearsBtn);
  }

  function syncFilterUI() {
    document.querySelectorAll("#version-filters .chip[data-version-id]").forEach((btn) => {
      btn.classList.toggle("active", state.selectedVersions.has(btn.dataset.versionId));
    });
    document.querySelectorAll("#year-filters .chip[data-year]").forEach((btn) => {
      btn.classList.toggle("active", state.selectedYears.has(Number(btn.dataset.year)));
    });
    document.querySelectorAll("#window-selector button").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.months) === state.windowMonths);
    });
    document.querySelectorAll("#metric-selector button").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.metric === state.metric);
    });
    const projBtn = document.getElementById("btn-toggle-projection");
    if (projBtn) {
      projBtn.classList.toggle("active", state.showProjection);
    }
  }

  function syncGuideUI() {
    const enabled = state.guideEnabled;
    const guideSection = document.getElementById("guide-section");
    const guideBody = document.getElementById("guide-body");
    const tabsBar = document.getElementById("guide-tabs-bar");
    const titleToggle = document.getElementById("btn-guide-title-toggle");
    const switchBtn = document.getElementById("btn-guide-switch");
    const switchLabel = document.getElementById("guide-switch-label");
    const matrixHint = document.getElementById("matrix-cmp-hint");

    guideSection.classList.toggle("guide-card-collapsed", !enabled);
    guideBody.hidden = !enabled;
    tabsBar.classList.toggle("is-hidden", !enabled);
    matrixHint.classList.toggle("is-hidden", !enabled);

    titleToggle.setAttribute("aria-expanded", String(enabled));
    switchBtn.setAttribute("aria-checked", String(enabled));
    switchLabel.textContent = enabled ? "Guia ativo" : "Exibir guia";

    document.querySelectorAll("[data-guide-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.guideTab === state.guideTab);
    });
    document.getElementById("pane-timeline").classList.toggle("active", state.guideTab === "timeline");
    document.getElementById("pane-comparator").classList.toggle("active", state.guideTab === "comparator");

    document.querySelectorAll("[data-tl-scope]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tlScope === state.timelineScope);
    });
  }

  function getActiveRows(data, index) {
    const latestMonth = index.months[index.months.length - 1];
    const m1 = getOffsetMonth(index.months, 1);
    const m6 = getOffsetMonth(index.months, 6);
    const m12 = getOffsetMonth(index.months, 12);
    const m24 = getOffsetMonth(index.months, 23);
    const mWin = getOffsetMonth(index.months, Math.min(state.windowMonths - 1, index.months.length - 1));

    const rows = [];
    for (const v of data.versions) {
      if (!state.selectedVersions.has(v.id)) continue;
      for (const yr of v.years) {
        if (!state.selectedYears.has(yr)) continue;
        const sKey = `${v.id}|${yr}`;
        const sMap = index.bySeries.get(sKey);
        const latestRec = sMap?.get(latestMonth);
        if (!latestRec) continue;

        const c1 = computeChange(sMap, latestMonth, m1);
        const c6 = computeChange(sMap, latestMonth, m6);
        const c12 = computeChange(sMap, latestMonth, m12);
        const c24 = computeChange(sMap, latestMonth, m24);
        const cWin = computeChange(sMap, latestMonth, mWin);
        const fc = index.forecasts.get(sKey);

        rows.push({
          version: v,
          versionOrder: v.order,
          transmission: v.transmission,
          year: yr,
          codigoFipe: v.codigoFipe,
          currentPrice: latestRec.price,
          pct1m: c1.pct,
          diff1m: c1.diff,
          pct6m: c6.pct,
          diff6m: c6.diff,
          pct12m: c12.pct,
          diff12m: c12.diff,
          pct24m: c24.pct,
          diff24m: c24.diff,
          pctWin: cWin.pct,
          diffWin: cWin.diff,
          projPrice12m: fc?.end?.price ?? null,
          projLow12m: fc?.end?.low ?? null,
          projHigh12m: fc?.end?.high ?? null,
          projPct12m: fc?.end?.pctFromCurrent ?? null,
          projDiff12m: fc?.end?.diffFromCurrent ?? null
        });
      }
    }
    return rows;
  }

  function renderKPIs(rows, index) {
    const effectiveMonths = Math.min(state.windowMonths, index.months.length);
    document.getElementById("kpi-median-title").textContent = `Variação Mediana (${effectiveMonths}M)`;

    if (!rows.length) {
      ["kpi-min-val", "kpi-max-val", "kpi-median-val", "kpi-opp-val"].forEach(
        (id) => (document.getElementById(id).textContent = "—")
      );
      return;
    }

    const sortedByPrice = [...rows].sort((a, b) => a.currentPrice - b.currentPrice);
    const cheapest = sortedByPrice[0];
    const priciest = sortedByPrice[sortedByPrice.length - 1];

    document.getElementById("kpi-min-val").textContent = brlFmt.format(cheapest.currentPrice);
    document.getElementById("kpi-min-sub").textContent = `${cheapest.version.shortName} • ${cheapest.year}`;

    document.getElementById("kpi-max-val").textContent = brlFmt.format(priciest.currentPrice);
    document.getElementById("kpi-max-sub").textContent = `${priciest.version.shortName} • ${priciest.year}`;

    const validWin = rows.filter((r) => r.pctWin !== null);
    const medPct = median(validWin.map((r) => r.pctWin));
    const medDiff = median(validWin.map((r) => r.diffWin));

    if (medPct !== null) {
      document.getElementById("kpi-median-val").textContent = `${pctFmt.format(medPct)}%`;
      document.getElementById("kpi-median-sub").textContent = `Mediana de ${brlFmt.format(medDiff)} no período`;
    } else {
      document.getElementById("kpi-median-val").textContent = "—";
      document.getElementById("kpi-median-sub").textContent = "Sem histórico suficiente";
    }

    if (validWin.length) {
      const biggestDrop = [...validWin].sort((a, b) => a.pctWin - b.pctWin)[0];
      const bestHold = [...validWin].sort((a, b) => b.pctWin - a.pctWin)[0];
      document.getElementById("kpi-opp-val").textContent = `${pctFmt.format(biggestDrop.pctWin)}%`;
      document.getElementById("kpi-opp-sub").textContent =
        `${biggestDrop.version.shortName} ${biggestDrop.year} (${brlFmt.format(biggestDrop.diffWin)}) • Maior retenção: ${bestHold.version.trim} ${bestHold.year} (${pctFmt.format(bestHold.pctWin)}%)`;
    }
  }

  function renderChart(data, index) {
    const sliceMonths = index.months.slice(-state.windowMonths);
    const histLen = sliceMonths.length;
    const histLabels = sliceMonths.map((m) => index.monthLabels.get(m) || m);
    const projLabels = state.showProjection
      ? index.futureMonths.map((f) => f.label)
      : [];
    const labels = [...histLabels, ...projLabels];

    const datasets = [];
    for (const v of data.versions) {
      if (!state.selectedVersions.has(v.id)) continue;
      for (const yr of v.years) {
        if (!state.selectedYears.has(yr)) continue;
        const sKey = `${v.id}|${yr}`;
        const sMap = index.bySeries.get(sKey);
        if (!sMap) continue;

        const histPrices = sliceMonths.map((m) => sMap.get(m)?.price ?? null);
        const firstValid = histPrices.find((p) => p !== null);
        if (!firstValid) continue;

        const fc = state.showProjection ? index.forecasts.get(sKey) : null;
        const projPoints = fc ? fc.points : [];
        const allRawPrices = [...histPrices, ...projPoints.map((p) => p.price)];

        const seriesValues =
          state.metric === "brl"
            ? allRawPrices
            : allRawPrices.map((p) =>
                p === null ? null : Number((((p - firstValid) / firstValid) * 100).toFixed(2))
              );

        const baseDash = YEAR_DASH_PATTERNS[yr] || [];
        const projColor = hexToRgba(v.color, 0.65);

        const pointBgColors = seriesValues.map((_, idx) =>
          idx >= histLen ? "#0b1120" : v.color
        );
        const pointRadii = seriesValues.map((_, idx) => {
          if (idx === histLen - 1 && state.showProjection) return 3.5;
          if (idx >= histLen) return idx === seriesValues.length - 1 ? 3.2 : 2;
          return histLen <= 12 ? 3 : 2;
        });

        datasets.push({
          label: `${v.shortName} (${yr})`,
          data: seriesValues,
          borderColor: v.color,
          backgroundColor: v.color,
          pointBackgroundColor: pointBgColors,
          pointBorderColor: v.color,
          pointBorderWidth: 1.6,
          borderWidth: yr === 2021 ? 2.5 : 1.9,
          borderDash: baseDash,
          pointRadius: pointRadii,
          pointHoverRadius: 5,
          tension: 0.25,
          spanGaps: true,
          forecastMeta: projPoints,
          histLen,
          segment: {
            borderDash: (ctx) => (ctx.p1DataIndex >= histLen ? [3, 4] : baseDash),
            borderColor: (ctx) => (ctx.p1DataIndex >= histLen ? projColor : v.color)
          }
        });
      }
    }

    const projectionZonePlugin = {
      id: "projectionZone",
      beforeDatasetsDraw(chart) {
        if (!state.showProjection || histLen < 1) return;
        const xScale = chart.scales.x;
        const area = chart.chartArea;
        if (!xScale || !area) return;

        const xSplit = xScale.getPixelForValue(histLen - 1);
        if (!Number.isFinite(xSplit) || xSplit >= area.right) return;

        const { ctx } = chart;
        ctx.save();
        ctx.fillStyle = "rgba(56, 189, 248, 0.045)";
        ctx.fillRect(xSplit, area.top, area.right - xSplit, area.bottom - area.top);

        ctx.beginPath();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(148, 163, 184, 0.42)";
        ctx.lineWidth = 1;
        ctx.moveTo(xSplit, area.top);
        ctx.lineTo(xSplit, area.bottom);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.fillStyle = "rgba(56, 189, 248, 0.85)";
        ctx.font = "700 10px Inter, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText("PROJEÇÃO +12M", area.right - 8, area.top + 14);
        ctx.restore();
      }
    };

    const ctx = document.getElementById("history-chart").getContext("2d");
    if (state.chart) {
      state.chart.destroy();
    }

    state.chart = new Chart(ctx, {
      type: "line",
      data: { labels, datasets },
      plugins: [projectionZonePlugin],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: {
            position: "bottom",
            labels: {
              color: "#cbd5e1",
              boxWidth: 14,
              padding: 14,
              font: { size: 11, family: "Inter" }
            }
          },
          tooltip: {
            backgroundColor: "rgba(15, 23, 42, 0.96)",
            borderColor: "#334155",
            borderWidth: 1,
            titleColor: "#f8fafc",
            bodyColor: "#e2e8f0",
            padding: 10,
            callbacks: {
              title(items) {
                if (!items.length) return "";
                const idx = items[0].dataIndex;
                const rawLabel = items[0].label;
                return idx >= histLen ? `${rawLabel} • Projeção Estatística` : rawLabel;
              },
              label(context) {
                const val = context.parsed.y;
                if (val === null || val === undefined) return `${context.dataset.label}: —`;
                const idx = context.dataIndex;
                const dsHistLen = context.dataset.histLen ?? histLen;

                if (idx >= dsHistLen) {
                  const fcPoint = context.dataset.forecastMeta?.[idx - dsHistLen];
                  if (fcPoint) {
                    const mainTxt =
                      state.metric === "brl"
                        ? brlFmt.format(fcPoint.price)
                        : `${pctFmt.format(val)}%`;
                    return ` ${context.dataset.label}: ${mainTxt} (${pctFmt.format(fcPoint.pctFromCurrent)}% vs. atual | faixa ${brlFmt.format(fcPoint.low)}–${brlFmt.format(fcPoint.high)})`;
                  }
                }

                if (state.metric === "brl") {
                  return ` ${context.dataset.label}: ${brlFmt.format(val)}`;
                }
                return ` ${context.dataset.label}: ${pctFmt.format(val)}%`;
              }
            }
          }
        },
        scales: {
          x: {
            grid: { color: "rgba(51, 65, 85, 0.25)" },
            ticks: {
              color: (c) => (c.index >= histLen ? "#38bdf8" : "#94a3b8"),
              font: { size: 11 }
            }
          },
          y: {
            grid: { color: "rgba(51, 65, 85, 0.3)" },
            ticks: {
              color: "#94a3b8",
              font: { size: 11 },
              callback(value) {
                if (state.metric === "brl") {
                  return "R$ " + Math.round(value / 1000) + "k";
                }
                return `${pctFmt.format(value)}%`;
              }
            }
          }
        }
      }
    });
  }

  function renderMatrix(data, index) {
    const latestMonth = index.months[index.months.length - 1];
    const effectiveMonths = Math.min(state.windowMonths, index.months.length);
    const mWin = getOffsetMonth(index.months, effectiveMonths - 1);

    const thead = document.querySelector("#matrix-table thead");
    const tbody = document.querySelector("#matrix-table tbody");

    thead.innerHTML = `
      <tr>
        <th>Versão</th>
        <th>Código FIPE</th>
        ${ALL_YEARS.map((y) => `<th class="num">${y}</th>`).join("")}
      </tr>
    `;

    const htmlRows = [];
    for (const v of data.versions) {
      const cells = ALL_YEARS.map((yr) => {
        const sMap = index.bySeries.get(`${v.id}|${yr}`);
        const cur = sMap?.get(latestMonth);
        if (!cur) {
          return `<td class="matrix-empty">—</td>`;
        }

        const carId = `${v.id}:${yr}`;
        const showCmpState = state.guideEnabled;
        const isA = showCmpState && state.compareA === carId;
        const isB = showCmpState && state.compareB === carId;

        const interactiveCls = showCmpState ? " matrix-cell-clickable" : "";
        const selectedCls = isA
          ? " matrix-cell-selected-a"
          : isB
            ? " matrix-cell-selected-b"
            : "";
        const slotBadge = isA
          ? '<span class="cmp-slot-tag cmp-slot-a">A</span>'
          : isB
            ? '<span class="cmp-slot-tag cmp-slot-b">B</span>'
            : "";
        const titleAttr = showCmpState
          ? ` title="Clique para enviar ${v.shortName} ${yr} ao comparador de equipamentos"`
          : "";

        const chg = computeChange(sMap, latestMonth, mWin);
        const prevYearRec = index.bySeries.get(`${v.id}|${yr - 1}`)?.get(latestMonth);
        const stepHtml = prevYearRec
          ? `<div class="matrix-step">+${brlFmt.format(cur.price - prevYearRec.price)} vs ${yr - 1}</div>`
          : `<div class="matrix-step">&nbsp;</div>`;

        return `
          <td class="matrix-cell${interactiveCls}${selectedCls}" data-car-id="${carId}"${titleAttr}>
            <div class="matrix-price">${slotBadge}${brlFmt.format(cur.price)}</div>
            <div style="margin-top:3px">${formatDeltaBadge(chg.pct, chg.diff)}</div>
            ${stepHtml}
          </td>
        `;
      }).join("");

      htmlRows.push(`
        <tr>
          <td>
            <span class="version-tag">
              <span class="chip-dot" style="background:${v.color}"></span>
              ${v.shortName}
            </span>
          </td>
          <td class="code-mono">${v.codigoFipe}</td>
          ${cells}
        </tr>
      `);
    }

    tbody.innerHTML = htmlRows.join("");

    if (state.guideEnabled) {
      tbody.querySelectorAll(".matrix-cell-clickable").forEach((cell) => {
        cell.addEventListener("click", () => {
          const carId = cell.dataset.carId;
          if (state.nextClickSlot === "A") {
            state.compareA = carId;
            state.nextClickSlot = "B";
          } else {
            if (carId !== state.compareA) {
              state.compareB = carId;
            }
            state.nextClickSlot = "A";
            state.guideTab = "comparator";
            syncGuideUI();
          }
          renderMatrix(data, index);
          renderComparator(data, index);
        });
      });
    }
  }

  function renderTimeline(data) {
    const specs = data.specs;
    const grid = document.getElementById("timeline-grid");
    if (!specs || !Array.isArray(specs.timeline)) {
      grid.innerHTML = '<div class="empty-state">Dados da timeline não encontrados.</div>';
      return;
    }

    const scopeFilter = state.timelineScope;
    grid.innerHTML = specs.timeline
      .map((item) => {
        const filteredChanges = item.changes.filter((c) => {
          if (scopeFilter === "all") return true;
          return c.scope === scopeFilter || c.scope === "all";
        });

        const trimExisted =
          scopeFilter === "all" || !(scopeFilter === "lx" && item.year < 2020);

        const changesHtml = !trimExisted
          ? `<p class="timeline-empty-note">A versão LX ainda não era comercializada no ano-modelo ${item.year} (estreou apenas no facelift de 2020).</p>`
          : filteredChanges.length
            ? `<ul class="timeline-changes">
                ${filteredChanges
                  .map(
                    (c) => `
                    <li>
                      <span class="scope-tag scope-${c.scope}">${c.scopeLabel}</span>${c.text}
                    </li>
                  `
                  )
                  .join("")}
              </ul>`
            : `<p class="timeline-empty-note">Sem alterações específicas para esta versão em ${item.year}.</p>`;

        return `
          <article class="timeline-card${!trimExisted ? " dimmed" : ""}">
            <div>
              <div class="timeline-top">
                <span class="timeline-year">${item.year}</span>
                <span class="timeline-badge">${item.badge}</span>
              </div>
              <div class="timeline-title">${item.title}</div>
              ${changesHtml}
            </div>
            <button class="chip chip-mini timeline-footer-btn" type="button" data-tl-jump-year="${item.year}">
              Ver ${item.year} no gráfico ↑
            </button>
          </article>
        `;
      })
      .join("");

    grid.querySelectorAll("[data-tl-jump-year]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const yr = Number(btn.dataset.tlJumpYear);
        data.versions.forEach((v) => state.selectedVersions.add(v.id));
        state.selectedYears = new Set([yr]);
        syncFilterUI();
        renderAll();
        document.getElementById("chart-section").scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
  }

  function populateComparatorSelects(data, index) {
    const latestMonth = index.months[index.months.length - 1];
    const selA = document.getElementById("cmp-select-a");
    const selB = document.getElementById("cmp-select-b");

    const optionsHtml = [];
    for (const v of data.versions) {
      const groupOpts = v.years
        .map((yr) => {
          const rec = index.bySeries.get(`${v.id}|${yr}`)?.get(latestMonth);
          const priceTxt = rec ? ` — ${brlFmt.format(rec.price)}` : "";
          return `<option value="${v.id}:${yr}">${v.shortName} (${yr})${priceTxt}</option>`;
        })
        .join("");
      optionsHtml.push(`<optgroup label="${v.shortName}">${groupOpts}</optgroup>`);
    }

    selA.innerHTML = optionsHtml.join("");
    selB.innerHTML = optionsHtml.join("");
    selA.value = state.compareA;
    selB.value = state.compareB;
  }

  function renderTrimLadder(data) {
    const specs = data.specs;
    if (!specs || !Array.isArray(specs.trimLadder)) return;

    const ladderGrid = document.getElementById("ladder-grid");
    ladderGrid.innerHTML = specs.trimLadder
      .map(
        (step) => `
        <div class="ladder-card" style="border-top: 3px solid ${step.color}">
          <h4>${step.name}</h4>
          <p class="ladder-tagline">${step.tagline}</p>
          <ul class="ladder-list">
            ${step.highlights.map((h) => `<li>${h}</li>`).join("")}
          </ul>
        </div>
      `
      )
      .join("");
  }

  function renderComparator(data, index) {
    const specs = data.specs;
    if (!specs || !Array.isArray(specs.features)) return;

    const selA = document.getElementById("cmp-select-a");
    const selB = document.getElementById("cmp-select-b");
    if (selA.value !== state.compareA) selA.value = state.compareA;
    if (selB.value !== state.compareB) selB.value = state.compareB;

    const [vIdA, yrAStr] = state.compareA.split(":");
    const [vIdB, yrBStr] = state.compareB.split(":");
    const yrA = Number(yrAStr);
    const yrB = Number(yrBStr);

    const vA = index.versionMap.get(vIdA);
    const vB = index.versionMap.get(vIdB);
    const latestMonth = index.months[index.months.length - 1];
    const m12 = getOffsetMonth(index.months, 12);

    const sMapA = index.bySeries.get(`${vIdA}|${yrA}`);
    const sMapB = index.bySeries.get(`${vIdB}|${yrB}`);
    const recA = sMapA?.get(latestMonth);
    const recB = sMapB?.get(latestMonth);

    const labelA = `${vA?.shortName || vIdA} ${yrA}`;
    const labelB = `${vB?.shortName || vIdB} ${yrB}`;

    document.getElementById("cmp-price-a").textContent = recA ? brlFmt.format(recA.price) : "—";
    document.getElementById("cmp-price-b").textContent = recB ? brlFmt.format(recB.price) : "—";

    const verdictEl = document.getElementById("cmp-verdict");
    if (recA && recB) {
      const diff = recB.price - recA.price;
      const diffPct = (diff / recA.price) * 100;
      const c12A = computeChange(sMapA, latestMonth, m12);
      const c12B = computeChange(sMapB, latestMonth, m12);

      let diffSentence = "";
      if (Math.abs(diff) < 1) {
        diffSentence = `<strong>${labelA}</strong> e <strong>${labelB}</strong> têm exatamente o mesmo valor na FIPE hoje (<strong>${brlFmt.format(recA.price)}</strong>).`;
      } else if (diff > 0) {
        diffSentence = `Subir do <strong>${labelA}</strong> para o <strong>${labelB}</strong> custa <strong>+${brlFmt.format(diff)}</strong> na FIPE hoje (<strong>${pctFmt.format(diffPct)}%</strong>).`;
      } else {
        diffSentence = `O <strong>${labelB}</strong> custa <strong>${brlFmt.format(Math.abs(diff))} a menos</strong> na FIPE hoje que o <strong>${labelA}</strong> (<strong>${pctFmt.format(diffPct)}%</strong>).`;
      }

      verdictEl.innerHTML = `
        <div class="cmp-verdict-main">${diffSentence}</div>
        <div class="meta-pills">
          <span class="pill">12M ${labelA}: ${formatDeltaBadge(c12A.pct, c12A.diff)}</span>
          <span class="pill">12M ${labelB}: ${formatDeltaBadge(c12B.pct, c12B.diff)}</span>
        </div>
      `;
    }

    const bWins = [];
    const aWins = [];
    const fullRows = [];

    for (const feat of specs.features) {
      const tA = resolveCarFeature(feat, vIdA, yrA);
      const tB = resolveCarFeature(feat, vIdB, yrB);

      if (tB.rank > tA.rank) {
        bWins.push({
          styleOnly: false,
          html: `<strong>${feat.name}:</strong> ${tB.label} <span class="cmp-vs-muted">(vs. ${tA.label})</span>`
        });
      } else if (tA.rank > tB.rank) {
        aWins.push({
          styleOnly: false,
          html: `<strong>${feat.name}:</strong> ${tA.label} <span class="cmp-vs-muted">(vs. ${tB.label})</span>`
        });
      } else if (tA.label !== tB.label) {
        bWins.push({
          styleOnly: true,
          html: `<strong>${feat.name}:</strong> ${tB.label}`
        });
        aWins.push({
          styleOnly: true,
          html: `<strong>${feat.name}:</strong> ${tA.label}`
        });
      }

      fullRows.push({
        name: feat.name,
        labelA: tA.label,
        labelB: tB.label,
        winA: tA.rank > tB.rank,
        winB: tB.rank > tA.rank
      });
    }

    document.getElementById("cmp-title-b-wins").innerHTML =
      `<span class="cmp-slot-tag cmp-slot-b">B</span> Diferenciais do ${labelB}`;
    document.getElementById("cmp-title-a-wins").innerHTML =
      `<span class="cmp-slot-tag cmp-slot-a">A</span> Diferenciais do ${labelA}`;

    document.getElementById("cmp-list-b-wins").innerHTML = bWins.length
      ? bWins.map((it) => `<li class="${it.styleOnly ? "style-diff" : ""}">${it.html}</li>`).join("")
      : `<li class="style-diff">Nenhum equipamento adicional em relação ao ${labelA}.</li>`;

    document.getElementById("cmp-list-a-wins").innerHTML = aWins.length
      ? aWins.map((it) => `<li class="${it.styleOnly ? "style-diff" : ""}">${it.html}</li>`).join("")
      : `<li class="style-diff">Nenhum equipamento adicional em relação ao ${labelB}.</li>`;

    const fullThead = document.querySelector("#cmp-full-table thead");
    const fullTbody = document.querySelector("#cmp-full-table tbody");

    fullThead.innerHTML = `
      <tr>
        <th>Equipamento / Característica</th>
        <th><span class="cmp-slot-tag cmp-slot-a">A</span> ${labelA}</th>
        <th><span class="cmp-slot-tag cmp-slot-b">B</span> ${labelB}</th>
      </tr>
    `;

    fullTbody.innerHTML = fullRows
      .map(
        (r) => `
        <tr>
          <td><strong>${r.name}</strong></td>
          <td class="${r.winA ? "cmp-win-cell" : ""}">${r.winA ? "✓ " : ""}${r.labelA}</td>
          <td class="${r.winB ? "cmp-win-cell" : ""}">${r.winB ? "✓ " : ""}${r.labelB}</td>
        </tr>
      `
      )
      .join("");
  }

  function renderDetailTable(rows) {
    const tbody = document.querySelector("#detail-table tbody");
    const sorted = [...rows].sort((a, b) => {
      const va = a[state.sortKey];
      const vb = b[state.sortKey];
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      let cmp = 0;
      if (typeof va === "string") cmp = va.localeCompare(vb);
      else cmp = va - vb;
      return state.sortDir === "asc" ? cmp : -cmp;
    });

    tbody.innerHTML = sorted
      .map((r) => {
        const projPriceHtml =
          r.projPrice12m !== null
            ? `<strong>${brlFmt.format(r.projPrice12m)}</strong>
               <div class="proj-range-sub" title="Faixa estimada (±1σ): ${brlFmt.format(r.projLow12m)} a ${brlFmt.format(r.projHigh12m)}">
                 ${Math.round(r.projLow12m / 1000)}k – ${Math.round(r.projHigh12m / 1000)}k
               </div>`
            : "—";

        return `
        <tr>
          <td>
            <span class="version-tag">
              <span class="chip-dot" style="background:${r.version.color}"></span>
              ${r.version.shortName}
            </span>
          </td>
          <td>${r.transmission}</td>
          <td class="num"><strong>${r.year}</strong></td>
          <td class="code-mono">${r.codigoFipe}</td>
          <td class="num"><strong>${brlFmt.format(r.currentPrice)}</strong></td>
          <td class="num">${formatDeltaBadge(r.pct1m, r.diff1m)}</td>
          <td class="num">${formatDeltaBadge(r.pct6m, r.diff6m)}</td>
          <td class="num">${formatDeltaBadge(r.pct12m, r.diff12m)}</td>
          <td class="num">${formatDeltaBadge(r.pct24m, r.diff24m)}</td>
          <td class="num proj-cell">${projPriceHtml}</td>
          <td class="num proj-cell">${formatDeltaBadge(r.projPct12m, r.projDiff12m)}</td>
        </tr>
      `;
      })
      .join("");
  }

  function exportCsv(data) {
    const versionMap = new Map(data.versions.map((v) => [v.id, v]));
    const header = [
      "mes_referencia",
      "mes_rotulo",
      "tabela_fipe_id",
      "codigo_fipe",
      "versao",
      "cambio",
      "ano_modelo",
      "valor_brl"
    ].join(",");

    const lines = data.records.map((r) => {
      const v = versionMap.get(r.versionId);
      return [
        r.yearMonth,
        r.monthLabel,
        r.refCode,
        r.codigoFipe,
        `"${(v?.shortName || r.versionId).replace(/"/g, '""')}"`,
        v?.transmission || "",
        r.year,
        r.price.toFixed(2)
      ].join(",");
    });

    const blob = new Blob(["\uFEFF" + [header, ...lines].join("\n")], {
      type: "text/csv;charset=utf-8;"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `civic_g10_fipe_${data.meta.latestYearMonth || "historico"}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  let cachedIndex = null;

  function toggleGuideFeature() {
    state.guideEnabled = !state.guideEnabled;
    syncGuideUI();
    renderMatrix(state.data, cachedIndex);
    if (state.guideEnabled) {
      renderTimeline(state.data);
      renderComparator(state.data, cachedIndex);
    }
  }

  function renderAll() {
    const rows = getActiveRows(state.data, cachedIndex);
    renderKPIs(rows, cachedIndex);
    renderChart(state.data, cachedIndex);
    renderMatrix(state.data, cachedIndex);
    if (state.guideEnabled) {
      renderTimeline(state.data);
      renderComparator(state.data, cachedIndex);
    }
    renderDetailTable(rows);
  }

  function bindEvents() {
    document.getElementById("btn-all-versions").addEventListener("click", () => {
      state.data.versions.forEach((v) => state.selectedVersions.add(v.id));
      syncFilterUI();
      renderAll();
    });

    document.getElementById("btn-only-cvt").addEventListener("click", () => {
      state.selectedVersions.clear();
      state.data.versions
        .filter((v) => v.transmission === "CVT")
        .forEach((v) => state.selectedVersions.add(v.id));
      syncFilterUI();
      renderAll();
    });

    document.querySelectorAll("#window-selector button").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.windowMonths = Number(btn.dataset.months);
        syncFilterUI();
        renderAll();
      });
    });

    document.querySelectorAll("#metric-selector button").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.metric = btn.dataset.metric;
        syncFilterUI();
        renderAll();
      });
    });

    document.getElementById("btn-toggle-projection").addEventListener("click", () => {
      state.showProjection = !state.showProjection;
      syncFilterUI();
      renderChart(state.data, cachedIndex);
    });

    document.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = btn.dataset.preset;
        if (preset.startsWith("year-")) {
          const yr = Number(preset.split("-")[1]);
          state.data.versions.forEach((v) => state.selectedVersions.add(v.id));
          state.selectedYears = new Set([yr]);
        } else if (preset === "trim-exl") {
          state.selectedVersions = new Set(["exl-cvt"]);
          state.selectedYears = new Set(ALL_YEARS);
        } else if (preset === "trim-touring") {
          state.selectedVersions = new Set(["touring-cvt"]);
          state.selectedYears = new Set(ALL_YEARS);
        } else if (preset === "all") {
          state.data.versions.forEach((v) => state.selectedVersions.add(v.id));
          state.selectedYears = new Set(ALL_YEARS);
        }
        syncFilterUI();
        renderAll();
      });
    });

    // Guide Feature Toggle
    document.getElementById("btn-guide-title-toggle").addEventListener("click", toggleGuideFeature);
    document.getElementById("btn-guide-switch").addEventListener("click", toggleGuideFeature);

    // Guide Tabs
    document.querySelectorAll("[data-guide-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.guideTab = btn.dataset.guideTab;
        if (!state.guideEnabled) {
          state.guideEnabled = true;
          renderMatrix(state.data, cachedIndex);
        }
        syncGuideUI();
        renderTimeline(state.data);
        renderComparator(state.data, cachedIndex);
      });
    });

    // Timeline Scope Filter
    document.querySelectorAll("[data-tl-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.timelineScope = btn.dataset.tlScope;
        syncGuideUI();
        renderTimeline(state.data);
      });
    });

    // Comparator Selectors
    document.getElementById("cmp-select-a").addEventListener("change", (e) => {
      state.compareA = e.target.value;
      renderMatrix(state.data, cachedIndex);
      renderComparator(state.data, cachedIndex);
    });

    document.getElementById("cmp-select-b").addEventListener("change", (e) => {
      state.compareB = e.target.value;
      renderMatrix(state.data, cachedIndex);
      renderComparator(state.data, cachedIndex);
    });

    document.getElementById("btn-cmp-swap").addEventListener("click", () => {
      const tmp = state.compareA;
      state.compareA = state.compareB;
      state.compareB = tmp;
      renderMatrix(state.data, cachedIndex);
      renderComparator(state.data, cachedIndex);
    });

    document.querySelectorAll("#detail-table th.sortable").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.sort;
        if (state.sortKey === key) {
          state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
        } else {
          state.sortKey = key;
          state.sortDir = "asc";
        }
        renderAll();
      });
    });

    document.getElementById("btn-export-csv").addEventListener("click", () => {
      exportCsv(state.data);
    });
  }

  async function init() {
    try {
      const data = await loadData();
      state.data = data;
      data.versions.forEach((v) => state.selectedVersions.add(v.id));
      state.selectedYears = new Set(ALL_YEARS);

      cachedIndex = buildIndex(data);
      renderHeader(data, cachedIndex);
      renderFilterControls(data);
      populateComparatorSelects(data, cachedIndex);
      renderTrimLadder(data);
      bindEvents();
      syncGuideUI();
      renderAll();
    } catch (err) {
      console.error(err);
      document.querySelector(".container").innerHTML = `
        <div class="section-card empty-state">
          <h2>Base de dados ainda não gerada</h2>
          <p style="margin-top:0.5rem">Execute <code>node scripts/fetch-fipe.mjs --months 24</code> para realizar a carga inicial da Tabela FIPE.</p>
        </div>
      `;
    }
  }

  init();
})();
