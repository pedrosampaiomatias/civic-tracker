# Monitor Honda Civic G10 — Evolução de Preços (FIPE + Preparação Regional PB/PE)

Painel web e coletor automatizado para registrar e comparar a evolução de preços do **Honda Civic G10 (2017–2021)** ao longo do tempo, cobrindo todas as versões sedã (**2.0 Flex Aspiradas e Touring 1.5 Turbo**, *excluindo apenas o cupê Si*).

---

## Versões Mapeadas (25 combinações)

| Código FIPE | Versão | Motor / Combustível | Câmbio | Anos-Modelo |
| :--- | :--- | :--- | :--- | :--- |
| `014093-7` | **Civic Sport 2.0 16V** | 2.0 Flex | Manual | 2017, 2018, 2019 |
| `014092-9` | **Civic Sport 2.0 16V** | 2.0 Flex | CVT (Aut.) | 2017, 2018, 2019, 2020, 2021 |
| `014103-8` | **Civic LX 2.0 16V** | 2.0 Flex | CVT (Aut.) | 2020, 2021 |
| `014091-0` | **Civic EX 2.0 16V** | 2.0 Flex | CVT (Aut.) | 2017, 2018, 2019, 2020, 2021 |
| `014090-2` | **Civic EXL 2.0 16V** | 2.0 Flex | CVT (Aut.) | 2017, 2018, 2019, 2020, 2021 |
| `014089-9` | **Civic Touring 1.5 Turbo 16V** | 1.5 Turbo Gasolina | CVT (Aut.) | 2017, 2018, 2019, 2020, 2021 |

---

## Estrutura do Repositório

* `config/catalog.json` — Catálogo padronizado de códigos FIPE, anos-modelo e configuração regional da Fase B (`João Pessoa - PB`, `Campina Grande - PB` e `Recife / RMR - PE`).
* `config/specs_g10.json` — Base estática com a **Linha do Tempo (2017–2021)**, escada de equipamentos entre versões e matriz comparativa de 22 itens técnicos.
* `scripts/fetch-fipe.mjs` — Coletor Node.js (zero dependências externas) com controle de taxa, retry automático e checkpoint mensal.
* `data/fipe_history.json` e `data/fipe_history.csv` — Série histórica consolidada (pronta para Excel / Google Sheets / análises).
* `docs/` — Painel interativo estático pronto para **GitHub Pages** (também abre localmente dando duplo-clique em `docs/index.html`), incluindo gráficos, matriz degrau de preço, timeline 2017–2021 e comparador *"Vale o Degrau?"* (`Carro A vs. Carro B`).
* `.github/workflows/update-fipe.yml` — Automação mensal no **GitHub Actions** (executa nos dias 2, 5 e 10 de cada mês às 08h BRT sem precisar do PC ligado).

---

## Como ativar na nuvem (GitHub Actions + GitHub Pages)

1. **Crie um repositório no GitHub** (ex.: `civic-tracker`, preferencialmente público para usar GitHub Pages e GitHub Actions gratuitamente sem limites).
2. **Envie esta pasta para o GitHub:**
   ```powershell
   cd D:\Git\civic-tracker
   git remote add origin https://github.com/SEU_USUARIO/civic-tracker.git
   git push -u origin main
   ```
3. **Ative o painel web (GitHub Pages):**
   * No repositório do GitHub, acesse **Settings → Pages**.
   * Em **Build and deployment → Source**, selecione **Deploy from a branch**.
   * Escolha a branch **`main`** e a pasta **`/docs`**, e clique em **Save**.
   * Em ~1 minuto seu painel estará disponível em `https://SEU_USUARIO.github.io/civic-tracker/` e será atualizado sozinho todo mês!

> **Nota sobre permissões da Action:** Em **Settings → Actions → General → Workflow permissions**, confirme que a opção **Read and write permissions** está marcada (o workflow já declara `permissions: contents: write`).

---

## Comandos Úteis (Execução Local Opcional)

Requer apenas **Node.js 20+** (nenhum `npm install` é necessário):

```powershell
# Verificar e coletar apenas o mês mais recente da FIPE (~27 segundos)
npm run fetch

# Preencher/verificar os últimos 24 meses
npm run backfill

# Regerar CSV e bundle do dashboard a partir do JSON existente
npm run rebuild
```

---

## Etapa 2 Ativa: Mercado Regional PB/PE/CE (Coleta Sob Demanda)

O painel conta com uma segunda aba dedicada (**Mercado Regional: João Pessoa • Campina Grande • Recife • Juazeiro do Norte**) que cruza os anúncios reais da **OLX** (com teto de `100.000 km` e sem teto de preço) contra a **Tabela FIPE vigente**:

* `data/regional_raw_latest.json` — Última captura bruta de anúncios da OLX (PB, Grande Recife e Cariri/CE).
* `scripts/ingest-regional.mjs` (`npm run ingest:regional`) — Filtra estritamente pelos municípios dos 4 polos (`João Pessoa`, `Campina Grande`, `Recife / RMR` e `Juazeiro do Norte / Cariri`), descarta palavras-chave indesejadas (`blindado`, `leilão`, `sinistro`, `repasse`, `si`), deduplica o mesmo carro físico anunciado mais de uma vez, detecta quedas de preço em anúncios recorrentes, calcula o ágio/deságio (`R$` e `%`) frente à FIPE e acumula um **histórico temporal de snapshots** em `data/regional_market.json`.
* Para atualizar os anúncios sob demanda, basta pedir uma nova varredura aqui no Antigravity (ou atualizar `data/regional_raw_latest.json` e rodar `npm run ingest:regional`) e publicar com `git push`.
