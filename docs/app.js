(function () {
  "use strict";

  const ALL_YEARS = [2017, 2018, 2019, 2020, 2021];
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
    selectedYears: new Set([2020, 2021]), // Seleção inicial limpa no gráfico; usuário pode alternar 17-21 com 1 clique
    windowMonths: 24,
    metric: "brl",
    sortKey: "currentPrice",
    sortDir: "asc",
    chart: null
  };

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
    const bySeries = new Map(); // key: `${versionId}|${year}` -> Map(yearMonth -> record)

    for (const r of data.records) {
      monthLabels.set(r.yearMonth, r.monthLabel);
      const sKey = `${r.versionId}|${r.year}`;
      if (!bySeries.has(sKey)) bySeries.set(sKey, new Map());
      bySeries.get(sKey).set(r.yearMonth, r);
    }

    return { months, monthLabels, bySeries };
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
          diffWin: cWin.diff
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
    const labels = sliceMonths.map((m) => index.monthLabels.get(m) || m);

    const datasets = [];
    for (const v of data.versions) {
      if (!state.selectedVersions.has(v.id)) continue;
      for (const yr of v.years) {
        if (!state.selectedYears.has(yr)) continue;
        const sMap = index.bySeries.get(`${v.id}|${yr}`);
        if (!sMap) continue;

        const rawPrices = sliceMonths.map((m) => sMap.get(m)?.price ?? null);
        const firstValid = rawPrices.find((p) => p !== null);
        if (!firstValid) continue;

        const seriesValues =
          state.metric === "brl"
            ? rawPrices
            : rawPrices.map((p) => (p === null ? null : Number((((p - firstValid) / firstValid) * 100).toFixed(2))));

        datasets.push({
          label: `${v.shortName} (${yr})`,
          data: seriesValues,
          borderColor: v.color,
          backgroundColor: v.color,
          borderWidth: yr === 2021 ? 2.6 : 1.9,
          borderDash: YEAR_DASH_PATTERNS[yr] || [],
          pointRadius: sliceMonths.length <= 12 ? 3 : 2,
          pointHoverRadius: 5,
          tension: 0.25,
          spanGaps: true
        });
      }
    }

    const ctx = document.getElementById("history-chart").getContext("2d");
    if (state.chart) {
      state.chart.destroy();
    }

    state.chart = new Chart(ctx, {
      type: "line",
      data: { labels, datasets },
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
              label(context) {
                const val = context.parsed.y;
                if (val === null || val === undefined) return `${context.dataset.label}: —`;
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
            ticks: { color: "#94a3b8", font: { size: 11 } }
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

    document.getElementById("matrix-subtitle").textContent =
      `Valores atuais na Tabela FIPE (${index.monthLabels.get(latestMonth) || latestMonth}) e variação acumulada em ${effectiveMonths} meses.`;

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
        const chg = computeChange(sMap, latestMonth, mWin);
        const prevYearRec = index.bySeries.get(`${v.id}|${yr - 1}`)?.get(latestMonth);
        const stepHtml = prevYearRec
          ? `<div class="matrix-step">+${brlFmt.format(cur.price - prevYearRec.price)} vs ${yr - 1}</div>`
          : `<div class="matrix-step">&nbsp;</div>`;

        return `
          <td class="matrix-cell">
            <div class="matrix-price">${brlFmt.format(cur.price)}</div>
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
      .map(
        (r) => `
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
        </tr>
      `
      )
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

  function renderAll() {
    const rows = getActiveRows(state.data, cachedIndex);
    renderKPIs(rows, cachedIndex);
    renderChart(state.data, cachedIndex);
    renderMatrix(state.data, cachedIndex);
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
        } else if (preset === "all") {
          state.data.versions.forEach((v) => state.selectedVersions.add(v.id));
          state.selectedYears = new Set(ALL_YEARS);
        }
        syncFilterUI();
        renderAll();
      });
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
      bindEvents();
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
