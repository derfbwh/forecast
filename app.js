/**
 * 2026 US House & Senate Forecast Model - Main Orchestrator & UI Controller
 */

document.addEventListener("DOMContentLoaded", () => {
    const ENGINE = window.ForecastEngine;
    const CONFIG = ENGINE.CONFIG;

    // A full 20,000-run forecast takes ~150ms. That is fine on release but far
    // too slow to fire on every `input` event of a slider drag, so drags get a
    // cheaper preview and the definitive run lands when the handle is dropped.
    const PREVIEW_SIM_COUNT = 5000;

    // How much weight a fresh poll needs before it fully displaces the
    // hand-maintained baseline for a race.
    const BASELINE_PRIOR_WEIGHT = 1.0;
    // Polls lose half their weight roughly every 6 weeks.
    const POLL_HALF_LIFE_DAYS = 42;

    /* -------------------------------------------------------------- *
     * 1. Application state
     * -------------------------------------------------------------- */

    let activeSenatePolls = [];
    let activeHousePolls = [];
    let genericBallotShift = 0.0;
    let selectedStateAbbr = null;
    let lastSimResult = null;

    // Manually entered overrides for this session.
    let sessionPolls = [];
    // Polls parsed out of a CSV feed (local polls.csv or a user-supplied URL).
    let importedPolls = [];
    // Provenance of whatever feed is currently loaded.
    let feedMeta = { source: null, rowCount: 0, newestDate: null };

    let senateChartInstance = null;
    let houseChartInstance = null;
    let pendingSimHandle = null;

    const clone = value => JSON.parse(JSON.stringify(value));

    /* -------------------------------------------------------------- *
     * 2. DOM cache
     * -------------------------------------------------------------- */

    const $ = id => document.getElementById(id);

    const elements = {
        tabButtons: document.querySelectorAll(".tab-btn[data-tab]"),
        tabContents: document.querySelectorAll(".tab-content"),

        senateDemProb: $("senateDemProb"),
        senateRepProb: $("senateRepProb"),
        senateTieChance: $("senateTieChance"),
        senateDemSeats: $("senateDemSeats"),
        senateRepSeats: $("senateRepSeats"),
        senateInterval: $("senateInterval"),
        senateTippingPoint: $("senateTippingPoint"),
        senateUpset: $("senateUpset"),

        houseDemProb: $("houseDemProb"),
        houseRepProb: $("houseRepProb"),
        houseDemSeats: $("houseDemSeats"),
        houseRepSeats: $("houseRepSeats"),
        houseInterval: $("houseInterval"),
        houseDemProbHeader: $("houseDemProbHeader"),
        houseRepProbHeader: $("houseRepProbHeader"),

        senateProgressBar: $("senateProgressBar"),
        senateProgressBarRep: $("senateProgressBarRep"),
        houseProgressBar: $("houseProgressBar"),
        houseProgressBarRep: $("houseProgressBarRep"),
        houseTabProgressBar: $("houseTabProgressBar"),
        houseTabProgressBarRep: $("houseTabProgressBarRep"),
        senateNeedle: $("senateNeedle"),
        houseNeedle: $("houseNeedle"),

        genericSlider: $("genericSlider"),
        genericSliderVal: $("genericSliderVal"),

        detailsPanel: $("detailsPanel"),
        detailsClose: $("detailsClose"),
        detailsStateName: $("detailsStateName"),
        detailsIncumbent: $("detailsIncumbent"),
        detailsPVI: $("detailsPVI"),
        detailsDemCand: $("detailsDemCand"),
        detailsRepCand: $("detailsRepCand"),
        detailsWinRate: $("detailsWinRate"),
        detailsRating: $("detailsRating"),
        detailsPollsList: $("detailsPollsList"),

        senateTableBody: $("senateTableBody"),
        houseTableBody: $("houseTableBody"),
        sessionPollsBody: $("sessionPollsBody"),
        battlegroundLinks: $("battlegroundLinks"),

        addPollForm: $("addPollForm"),
        pollTargetType: $("pollTargetType"),
        pollStateSelect: $("pollStateSelect"),
        pollDistrictSelect: $("pollDistrictSelect"),
        pollsterInput: $("pollster"),
        pollDemInput: $("pollDem"),
        pollRepInput: $("pollRep"),
        pollDateInput: $("pollDate"),

        apiFetchBtn: $("apiFetchBtn"),
        apiUrlInput: $("apiUrlInput"),
        apiStatusDot: $("apiStatusDot"),
        apiStatusText: $("apiStatusText"),
        resetDataBtn: $("resetDataBtn"),

        countdownTimer: $("countdownTimer"),
        dataVintage: $("dataVintage"),
        vintageDot: $("vintageDot"),
        vintageText: $("vintageText"),

        simCountLabel: $("simCountLabel"),
        asmDays: $("asmDays"),
        asmUncertainty: $("asmUncertainty"),
        asmPollWeight: $("asmPollWeight"),
        asmMidterm: $("asmMidterm"),
        asmNational: $("asmNational"),
        asmLocal: $("asmLocal"),

        creditsRunTime: $("creditsRunTime"),
        creditsFeedDate: $("creditsFeedDate")
    };

    /* -------------------------------------------------------------- *
     * 3. Formatting helpers
     * -------------------------------------------------------------- */

    // Pollster names and dates arrive from arbitrary CSV feeds and go straight
    // into innerHTML. Escape them.
    function escapeHtml(value) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    const formatPvi = pvi =>
        pvi > 0 ? `D+${pvi}` : pvi < 0 ? `R+${Math.abs(pvi)}` : "EVEN";

    const formatMargin = margin => {
        if (!isFinite(margin)) return "–";
        const rounded = Math.abs(margin) < 0.05 ? 0 : margin;
        if (rounded === 0) return "EVEN";
        return `${rounded > 0 ? "D" : "R"}+${Math.abs(rounded).toFixed(1)}`;
    };

    const ratingClass = rating => {
        if (rating.endsWith("D")) return "dem";
        if (rating.endsWith("R")) return "rep";
        return "tossup";
    };

    const parseDate = value => {
        if (!value) return null;
        const d = new Date(`${String(value).trim()}T12:00:00`);
        return isNaN(d.getTime()) ? null : d;
    };

    const daysSince = date => (Date.now() - date.getTime()) / 86400000;

    /* -------------------------------------------------------------- *
     * 4. Active dataset assembly
     * -------------------------------------------------------------- */

    /**
     * Rebuilds the active datasets from the immutable baseline plus every known
     * override, every time.
     *
     * The previous version mutated `activeSenatePolls` in place on each ingest,
     * so re-clicking "Ingest Feed" blended the same numbers in a second time and
     * the model drifted further from the data with every click. Recomputing from
     * baseline makes ingestion idempotent.
     */
    function rebuildActiveData() {
        activeSenatePolls = clone(window.ForecastData.senateBaselineData);
        activeHousePolls = clone(window.ForecastData.houseBaselineData);

        activeSenatePolls.forEach(r => { r.pollWeight = 0.9; r.pollCount = 0; });
        activeHousePolls.forEach(r => { r.pollWeight = 0.9; r.pollCount = 0; });

        // Manual entries are deliberate and recent, so they carry extra weight.
        const weighted = [
            ...importedPolls.map(p => ({ ...p, sourceWeight: 1.0 })),
            ...sessionPolls.map(p => ({ ...p, sourceWeight: 2.0 }))
        ];

        applyPolls(activeSenatePolls, "state", weighted.filter(p => p.type === "senate"));
        applyPolls(activeHousePolls, "district", weighted.filter(p => p.type === "house"));
    }

    /**
     * Recency-weighted blend of polls into a race's averages.
     *
     * The old model averaged every poll equally and hard-coded the blend at
     * 50/50 (manual) or 70/30 (CSV), which meant a 2025 poll counted exactly as
     * much as one taken last week - and polls.csv genuinely does mix the two.
     */
    function applyPolls(races, key, polls) {
        const byTarget = new Map();
        polls.forEach(poll => {
            // Rows that merely restate the baseline carry no new information.
            if (/baseline/i.test(poll.pollster || "")) return;

            const dem = parseFloat(poll.dem);
            const rep = parseFloat(poll.rep);
            if (!isFinite(dem) || !isFinite(rep) || dem <= 0 || rep <= 0) return;

            const date = parseDate(poll.date);
            const ageDays = date ? Math.max(0, daysSince(date)) : 120;
            const recency = Math.max(0.05, Math.pow(0.5, ageDays / POLL_HALF_LIFE_DAYS));

            const target = poll.target;
            if (!byTarget.has(target)) byTarget.set(target, []);
            byTarget.get(target).push({
                dem, rep, ageDays,
                weight: recency * (poll.sourceWeight || 1)
            });
        });

        races.forEach(race => {
            const entries = byTarget.get(race[key]);
            if (!entries || entries.length === 0) return;

            const totalWeight = entries.reduce((sum, e) => sum + e.weight, 0);
            if (totalWeight <= 0) return;

            const avgDem = entries.reduce((s, e) => s + e.weight * e.dem, 0) / totalWeight;
            const avgRep = entries.reduce((s, e) => s + e.weight * e.rep, 0) / totalWeight;

            // Fresh, plentiful polling displaces the baseline; a single stale
            // poll barely moves it.
            const alpha = totalWeight / (totalWeight + BASELINE_PRIOR_WEIGHT);

            race.demPoll = race.demPoll * (1 - alpha) + avgDem * alpha;
            race.repPoll = race.repPoll * (1 - alpha) + avgRep * alpha;
            race.pollCount = entries.length;
            race.newestPollAge = Math.min(...entries.map(e => e.ageDays));
            // Races with real recent numbers lean harder on polls than on PVI.
            race.pollWeight = 0.9 + 0.3 * alpha;
        });
    }

    /* -------------------------------------------------------------- *
     * 5. Countdown
     * -------------------------------------------------------------- */

    function updateCountdown() {
        const ms = ENGINE.getMillisecondsUntilElection();
        if (ms <= 0) {
            elements.countdownTimer.textContent = "TODAY IS ELECTION DAY!";
            return;
        }
        const totalSeconds = Math.floor(ms / 1000);
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        const pad = n => String(n).padStart(2, "0");
        elements.countdownTimer.textContent =
            `${days}d ${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s until the 2026 midterms`;
    }
    updateCountdown();
    setInterval(updateCountdown, 1000);

    /* -------------------------------------------------------------- *
     * 6. Data vintage strip
     * -------------------------------------------------------------- */

    function updateVintageStrip() {
        if (!elements.dataVintage) return;

        const dates = importedPolls
            .filter(p => !/baseline/i.test(p.pollster || ""))
            .map(p => parseDate(p.date))
            .filter(Boolean);

        if (dates.length === 0) {
            elements.dataVintage.hidden = false;
            elements.vintageDot.className = "vintage-dot warn";
            elements.vintageText.textContent =
                "No live polling loaded — every race is running on hand-maintained baselines.";
            if (elements.creditsFeedDate) elements.creditsFeedDate.textContent = "none";
            return;
        }

        const newest = new Date(Math.max(...dates.map(d => d.getTime())));
        const age = Math.floor(daysSince(newest));
        feedMeta.newestDate = newest;

        const iso = newest.toISOString().split("T")[0];
        let level = "ok";
        if (age > 60) level = "stale";
        else if (age > 21) level = "warn";

        const staleCount = dates.filter(d => daysSince(d) > 90).length;

        elements.dataVintage.hidden = false;
        elements.vintageDot.className = `vintage-dot ${level}`;
        elements.vintageText.textContent =
            `${dates.length} live poll${dates.length === 1 ? "" : "s"} loaded · newest ${iso} (${age} day${age === 1 ? "" : "s"} old)` +
            (staleCount ? ` · ${staleCount} older than 90 days and heavily discounted` : "") +
            (level === "stale" ? " · re-run scrape_polls.py before trusting these numbers" : "");

        if (elements.creditsFeedDate) elements.creditsFeedDate.textContent = iso;
    }

    /* -------------------------------------------------------------- *
     * 7. Form population
     * -------------------------------------------------------------- */

    function populateFormSelects() {
        elements.pollStateSelect.innerHTML = '<option value="">-- Select State --</option>';
        activeSenatePolls.forEach(race => {
            const opt = document.createElement("option");
            opt.value = race.state;
            opt.textContent = `${race.stateName} (Class II)`;
            elements.pollStateSelect.appendChild(opt);
        });

        elements.pollDistrictSelect.innerHTML = '<option value="">-- Select District --</option>';
        activeHousePolls.forEach(race => {
            const opt = document.createElement("option");
            opt.value = race.district;
            opt.textContent = race.district;
            elements.pollDistrictSelect.appendChild(opt);
        });

        if (elements.pollDateInput && !elements.pollDateInput.value) {
            elements.pollDateInput.value = new Date().toISOString().split("T")[0];
        }
    }

    elements.pollTargetType.addEventListener("change", e => {
        const isSenate = e.target.value === "senate";
        elements.pollStateSelect.parentElement.classList.toggle("hidden", !isSenate);
        elements.pollDistrictSelect.parentElement.classList.toggle("hidden", isSenate);
        elements.pollStateSelect.required = isSenate;
        elements.pollDistrictSelect.required = !isSenate;
    });

    /* -------------------------------------------------------------- *
     * 8. Tabs
     * -------------------------------------------------------------- */

    elements.tabButtons.forEach(btn => {
        btn.addEventListener("click", () => {
            elements.tabButtons.forEach(b => {
                b.classList.remove("active");
                b.setAttribute("aria-selected", "false");
            });
            elements.tabContents.forEach(c => c.classList.add("hidden"));

            btn.classList.add("active");
            btn.setAttribute("aria-selected", "true");
            document.getElementById(btn.dataset.tab).classList.remove("hidden");

            // Canvases sized while hidden render at zero height.
            if (btn.dataset.tab === "tab-simulator") renderCharts();
        });
    });

    function activateTab(tabId) {
        const btn = Array.from(elements.tabButtons).find(b => b.dataset.tab === tabId);
        if (btn) btn.click();
    }

    /* -------------------------------------------------------------- *
     * 9. Interactive SVG map
     * -------------------------------------------------------------- */

    function bindMapInteractions() {
        document.querySelectorAll(".map-state").forEach(statePath => {
            const stateAbbr = statePath.id;
            const race = activeSenatePolls.find(r => r.state === stateAbbr);

            if (!race) {
                statePath.style.opacity = "0.25";
                statePath.style.cursor = "default";
                statePath.setAttribute("aria-hidden", "true");
                return;
            }

            statePath.classList.add("active-election");
            // Keyboard reachable, and announced as an activatable control.
            statePath.setAttribute("role", "button");
            statePath.setAttribute("tabindex", "0");

            const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
            title.textContent = `${race.stateName} — ${race.incumbent} (${race.party})`;
            statePath.appendChild(title);

            const open = () => selectState(stateAbbr);
            statePath.addEventListener("click", open);
            statePath.addEventListener("keydown", e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    open();
                }
            });
        });
    }

    function selectState(stateAbbr) {
        document.querySelectorAll(".map-state").forEach(s => s.classList.remove("selected"));
        const path = document.getElementById(stateAbbr);
        if (path) path.classList.add("selected");
        selectedStateAbbr = stateAbbr;
        openStateDetailsDrawer(stateAbbr);
    }

    elements.detailsClose.addEventListener("click", () => {
        elements.detailsPanel.classList.add("hidden");
        document.querySelectorAll(".map-state").forEach(s => s.classList.remove("selected"));
        selectedStateAbbr = null;
    });

    document.addEventListener("keydown", e => {
        if (e.key === "Escape" && selectedStateAbbr) elements.detailsClose.click();
    });

    function openStateDetailsDrawer(stateAbbr) {
        const race = activeSenatePolls.find(r => r.state === stateAbbr);
        // The map is bound before the first (async) forecast completes, so a fast
        // click used to throw on a null result.
        if (!race || !lastSimResult) return;

        const simResult = lastSimResult.senate.raceRates.find(r => r.state === stateAbbr);

        elements.detailsStateName.textContent = race.stateName;
        elements.detailsIncumbent.textContent = `${race.incumbent} (${race.party})`;
        elements.detailsPVI.textContent = formatPvi(race.pvi);
        elements.detailsDemCand.textContent = race.demCandidate;
        elements.detailsRepCand.textContent = race.repCandidate;

        if (simResult) {
            elements.detailsWinRate.innerHTML = `
                <span class="prob-cell dem">${simResult.demChance.toFixed(1)}% Dem</span>
                <span class="prob-cell rep">${simResult.repChance.toFixed(1)}% Rep</span>
            `;
            elements.detailsRating.textContent = simResult.rating;
            elements.detailsRating.className = `details-stat-val rating-${ratingClass(simResult.rating)}`;
        }

        const statePolls = [
            ...sessionPolls.filter(p => p.target === stateAbbr),
            ...importedPolls.filter(p => p.target === stateAbbr)
        ];

        if (statePolls.length === 0) {
            elements.detailsPollsList.innerHTML =
                "<tr><td colspan='4' class='text-center' style='color: var(--text-muted);'>No custom polls for this state. Using baseline averages.</td></tr>";
        } else {
            elements.detailsPollsList.innerHTML = statePolls.map(p => `
                <tr>
                    <td>${escapeHtml(p.pollster)}</td>
                    <td class="mono-col">${escapeHtml(p.date)}</td>
                    <td class="mono-col text-center" style="color:var(--color-dem); font-weight:600;">${escapeHtml(p.dem)}%</td>
                    <td class="mono-col text-center" style="color:var(--color-rep); font-weight:600;">${escapeHtml(p.rep)}%</td>
                </tr>
            `).join("");
        }

        elements.detailsPanel.classList.remove("hidden");
        elements.detailsPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    /* -------------------------------------------------------------- *
     * 10. Simulation orchestration
     * -------------------------------------------------------------- */

    function runModelSimulation(options = {}) {
        lastSimResult = ENGINE.runMonteCarloForecast(
            activeSenatePolls,
            activeHousePolls,
            genericBallotShift,
            { simCount: options.preview ? PREVIEW_SIM_COUNT : undefined }
        );

        updateOverallKPIs();
        updateAssumptions();
        updateUSMapColors();
        populateSenateTable();
        populateHouseTable();
        populateBattlegroundLinks();
        renderCharts();

        if (!options.preview) {
            populateSessionPollsTable();
            if (elements.creditsRunTime) {
                elements.creditsRunTime.textContent = new Date().toLocaleString();
            }
        }

        if (selectedStateAbbr) openStateDetailsDrawer(selectedStateAbbr);
    }

    // Coalesce bursts of slider events into a single run. requestAnimationFrame
    // keeps drags smooth, but browsers pause it on a hidden tab - so fall back to
    // a timer there rather than leaving the forecast silently un-run.
    function scheduleSimulation(options) {
        if (pendingSimHandle) pendingSimHandle.cancel();

        const run = () => {
            pendingSimHandle = null;
            runModelSimulation(options);
        };

        if (document.hidden) {
            const id = setTimeout(run, 0);
            pendingSimHandle = { cancel: () => clearTimeout(id) };
        } else {
            const id = requestAnimationFrame(run);
            pendingSimHandle = { cancel: () => cancelAnimationFrame(id) };
        }
    }

    function updateOverallKPIs() {
        const { senate, house } = lastSimResult;

        elements.senateDemProb.textContent = `${senate.demChance.toFixed(1)}%`;
        elements.senateRepProb.textContent = `${senate.repChance.toFixed(1)}%`;
        elements.senateTieChance.textContent = `${senate.tieChance.toFixed(1)}%`;
        elements.senateDemSeats.textContent = senate.avgDem;
        elements.senateRepSeats.textContent = senate.avgRep;
        elements.senateInterval.textContent = `${senate.stats.p10}–${senate.stats.p90}`;
        elements.senateUpset.textContent = senate.upsetComparison;

        if (senate.tippingPoint) {
            elements.senateTippingPoint.textContent =
                `${senate.tippingPoint.stateName} (${senate.tippingPoint.tippingPointChance.toFixed(0)}%)`;
        }

        elements.houseDemProb.textContent = `${house.demChance.toFixed(1)}%`;
        elements.houseRepProb.textContent = `${house.repChance.toFixed(1)}%`;
        elements.houseDemSeats.textContent = house.avgDem;
        elements.houseRepSeats.textContent = house.avgRep;
        elements.houseInterval.textContent = `${house.stats.p10}–${house.stats.p90}`;

        // These two lived in the House tab and were never wired up at all.
        if (elements.houseDemProbHeader) {
            elements.houseDemProbHeader.textContent = `${house.demChance.toFixed(0)}%`;
        }
        if (elements.houseRepProbHeader) {
            elements.houseRepProbHeader.textContent = `${house.repChance.toFixed(0)}%`;
        }

        setControlBar(elements.senateProgressBar, elements.senateProgressBarRep, senate.demChance);
        setControlBar(elements.houseProgressBar, elements.houseProgressBarRep, house.demChance);
        setControlBar(elements.houseTabProgressBar, elements.houseTabProgressBarRep, house.demChance);

        setNeedle(elements.senateNeedle, senate.demChance);
        setNeedle(elements.houseNeedle, house.demChance);

        if (elements.simCountLabel) {
            elements.simCountLabel.textContent = lastSimResult.simCount.toLocaleString();
        }
    }

    // Both halves are absolutely positioned, so the Republican half has to be
    // driven too - previously it was left pinned at a hard-coded 50%.
    function setControlBar(demBar, repBar, demChance) {
        if (demBar) demBar.style.width = `${demChance}%`;
        if (repBar) repBar.style.width = `${100 - demChance}%`;
    }

    function setNeedle(needle, demChance) {
        if (!needle) return;
        needle.style.transform = `rotate(${(demChance - 50) * 1.6}deg)`;
        needle.style.background = demChance > 50 ? "var(--color-dem)" : "var(--color-rep)";
    }

    function updateAssumptions() {
        if (!elements.asmDays) return;
        const scale = CONFIG.ERROR_SCALE;
        const tf = lastSimResult.uncertaintyFactor;

        elements.asmDays.textContent = lastSimResult.daysLeft;
        elements.asmUncertainty.textContent = `${tf.toFixed(2)}×`;
        elements.asmPollWeight.textContent = `${(lastSimResult.pollWeight * 100).toFixed(0)}%`;
        elements.asmMidterm.textContent = `D+${lastSimResult.midtermSwing.toFixed(1)}`;
        elements.asmNational.textContent = `±${(scale.national * tf).toFixed(1)} pts`;
        elements.asmLocal.textContent =
            `±${(scale.senateState * tf).toFixed(1)} / ±${(scale.houseDistrict * tf).toFixed(1)} pts`;
    }

    function updateUSMapColors() {
        lastSimResult.senate.raceRates.forEach(rate => {
            const statePath = document.getElementById(rate.state);
            if (!statePath) return;
            statePath.classList.remove("safe-d", "likely-d", "lean-d", "tossup", "lean-r", "likely-r", "safe-r");
            statePath.classList.add(rate.rating.toLowerCase().replace(" ", "-"));
        });
    }

    /* -------------------------------------------------------------- *
     * 11. Tables
     * -------------------------------------------------------------- */

    function populateSenateTable() {
        const byState = new Map(activeSenatePolls.map(r => [r.state, r]));

        const sorted = [...lastSimResult.senate.raceRates].sort((a, b) => {
            const aComp = byState.get(a.state).isCompetitive;
            const bComp = byState.get(b.state).isCompetitive;
            if (aComp !== bComp) return aComp ? -1 : 1;
            return a.stateName.localeCompare(b.stateName);
        });

        elements.senateTableBody.innerHTML = sorted.map(rate => {
            const race = byState.get(rate.state);
            const pollNote = race.pollCount
                ? `<span class="poll-badge" title="${race.pollCount} live poll(s), newest ${Math.round(race.newestPollAge)}d old">${race.pollCount}p</span>`
                : "";
            return `
                <tr data-state="${escapeHtml(rate.state)}" class="${race.isCompetitive ? "row-competitive" : ""}" tabindex="0">
                    <td><strong>${escapeHtml(rate.stateName)}</strong> ${pollNote}</td>
                    <td>${escapeHtml(rate.incumbent)} (${escapeHtml(race.party)})</td>
                    <td class="mono-col">${formatPvi(rate.pvi)}</td>
                    <td class="mono-col text-center">${race.demPoll.toFixed(1)}%</td>
                    <td class="mono-col text-center">${race.repPoll.toFixed(1)}%</td>
                    <td class="mono-col text-center">${formatMargin(rate.expectedMargin)}</td>
                    <td class="mono-col text-center">${rate.tippingPointChance >= 0.5 ? rate.tippingPointChance.toFixed(0) + "%" : "—"}</td>
                    <td>
                        <span class="prob-cell ${ratingClass(rate.rating)}">
                            ${escapeHtml(rate.rating)} (${Math.max(rate.demChance, rate.repChance).toFixed(0)}%)
                        </span>
                    </td>
                </tr>
            `;
        }).join("");

        // Every seat opens the drawer now; previously only "competitive" rows
        // responded, while all of them showed a pointer cursor.
        elements.senateTableBody.querySelectorAll("tr[data-state]").forEach(tr => {
            const open = () => selectState(tr.dataset.state);
            tr.addEventListener("click", open);
            tr.addEventListener("keydown", e => {
                if (e.key === "Enter") { e.preventDefault(); open(); }
            });
        });
    }

    function populateHouseTable() {
        const byDistrict = new Map(activeHousePolls.map(r => [r.district, r]));

        const sorted = [...lastSimResult.house.raceRates]
            .sort((a, b) => Math.abs(a.expectedMargin) - Math.abs(b.expectedMargin));

        elements.houseTableBody.innerHTML = sorted.map(rate => {
            const race = byDistrict.get(rate.district);
            const pollNote = race.pollCount
                ? `<span class="poll-badge" title="${race.pollCount} live poll(s), newest ${Math.round(race.newestPollAge)}d old">${race.pollCount}p</span>`
                : "";
            return `
                <tr>
                    <td><strong>${escapeHtml(rate.district)}</strong> ${pollNote}</td>
                    <td>${escapeHtml(rate.incumbent)} (${escapeHtml(race.party)})</td>
                    <td class="mono-col">${formatPvi(rate.pvi)}</td>
                    <td class="mono-col text-center">${race.demPoll.toFixed(1)}%</td>
                    <td class="mono-col text-center">${race.repPoll.toFixed(1)}%</td>
                    <td class="mono-col text-center">${formatMargin(rate.expectedMargin)}</td>
                    <td>
                        <span class="prob-cell ${ratingClass(rate.rating)}">
                            ${escapeHtml(rate.rating)} (${Math.max(rate.demChance, rate.repChance).toFixed(0)}%)
                        </span>
                    </td>
                </tr>
            `;
        }).join("");
    }

    function populateSessionPollsTable() {
        if (sessionPolls.length === 0) {
            elements.sessionPollsBody.innerHTML =
                "<tr><td colspan='6' class='text-center' style='color:var(--text-muted);'>No manual overrides added yet in this session.</td></tr>";
            return;
        }

        elements.sessionPollsBody.innerHTML = sessionPolls.map((p, idx) => `
            <tr>
                <td class="mono-col">${escapeHtml(p.type.toUpperCase())}</td>
                <td><strong>${escapeHtml(p.target)}</strong></td>
                <td>${escapeHtml(p.pollster)}</td>
                <td class="mono-col text-center" style="color:var(--color-dem); font-weight:600;">${escapeHtml(p.dem)}%</td>
                <td class="mono-col text-center" style="color:var(--color-rep); font-weight:600;">${escapeHtml(p.rep)}%</td>
                <td><button type="button" class="btn-remove" data-index="${idx}">Remove</button></td>
            </tr>
        `).join("");

        elements.sessionPollsBody.querySelectorAll(".btn-remove").forEach(btn => {
            btn.addEventListener("click", () => {
                sessionPolls.splice(Number(btn.dataset.index), 1);
                rebuildActiveData();
                runModelSimulation();
            });
        });
    }

    function populateBattlegroundLinks() {
        if (!elements.battlegroundLinks) return;

        // Driven by the data rather than a hand-written list that silently rots
        // when the battleground set changes.
        const top = [...lastSimResult.senate.raceRates]
            .filter(r => activeSenatePolls.find(a => a.state === r.state).isCompetitive)
            .sort((a, b) => Math.abs(a.expectedMargin) - Math.abs(b.expectedMargin))
            .slice(0, 8);

        elements.battlegroundLinks.innerHTML = top.map(r => `
            <button type="button" class="battleground-chip" data-state="${escapeHtml(r.state)}">
                ${escapeHtml(r.stateName)}
                <span class="battleground-chip-margin ${r.expectedMargin > 0 ? "dem" : "rep"}">${formatMargin(r.expectedMargin)}</span>
            </button>
        `).join("");

        elements.battlegroundLinks.querySelectorAll(".battleground-chip").forEach(btn => {
            btn.addEventListener("click", () => {
                activateTab("tab-senate");
                selectState(btn.dataset.state);
            });
        });
    }

    /* -------------------------------------------------------------- *
     * 12. Generic ballot slider
     * -------------------------------------------------------------- */

    function setSliderDisplay(value) {
        const sign = value > 0 ? "+" : value < 0 ? "−" : "";
        const party = value > 0 ? "D" : value < 0 ? "R" : "EVEN";
        const text = value === 0 ? "EVEN" : `${party} ${sign === "−" ? "+" : sign}${Math.abs(value).toFixed(1)}`;
        elements.genericSliderVal.textContent = text;
        elements.genericSlider.setAttribute("aria-valuetext",
            value === 0 ? "Even national environment" : `${party === "D" ? "Democrats" : "Republicans"} plus ${Math.abs(value).toFixed(1)} points`);
    }

    elements.genericSlider.addEventListener("input", e => {
        genericBallotShift = parseFloat(e.target.value);
        setSliderDisplay(genericBallotShift);
        scheduleSimulation({ preview: true });
    });

    // Definitive full-resolution run once the handle is released.
    elements.genericSlider.addEventListener("change", () => {
        scheduleSimulation({ preview: false });
    });

    /* -------------------------------------------------------------- *
     * 13. Manual poll entry
     * -------------------------------------------------------------- */

    elements.addPollForm.addEventListener("submit", e => {
        e.preventDefault();

        const type = elements.pollTargetType.value;
        const target = type === "senate"
            ? elements.pollStateSelect.value
            : elements.pollDistrictSelect.value;
        if (!target) return;

        const dem = parseFloat(elements.pollDemInput.value);
        const rep = parseFloat(elements.pollRepInput.value);
        if (!isFinite(dem) || !isFinite(rep) || dem <= 0 || rep <= 0) return;

        sessionPolls.push({
            type,
            target,
            pollster: elements.pollsterInput.value.trim() || "Manual entry",
            dem,
            rep,
            date: elements.pollDateInput.value
        });

        elements.pollsterInput.value = "";
        elements.pollDemInput.value = "";
        elements.pollRepInput.value = "";

        rebuildActiveData();
        runModelSimulation();
    });

    elements.resetDataBtn.addEventListener("click", () => {
        sessionPolls = [];
        importedPolls = [];
        feedMeta = { source: null, rowCount: 0, newestDate: null };
        genericBallotShift = 0.0;
        elements.genericSlider.value = "0.0";
        setSliderDisplay(0);

        elements.apiStatusDot.className = "status-indicator success";
        elements.apiStatusText.textContent = "Reset — running on hand-maintained baselines";

        rebuildActiveData();
        updateVintageStrip();
        runModelSimulation();
    });

    /* -------------------------------------------------------------- *
     * 14. CSV ingestion
     * -------------------------------------------------------------- */

    function parsePollRows(rows, sourceLabel) {
        const parsed = [];
        let genericShift = null;

        rows.forEach(row => {
            const type = String(row.type || "senate").trim().toLowerCase();
            const dem = parseFloat(row.pct_dem ?? row.dem ?? NaN);
            const rep = parseFloat(row.pct_rep ?? row.rep ?? NaN);
            if (!isFinite(dem) || !isFinite(rep) || dem <= 0 || rep <= 0) return;

            const pollster = String(row.pollster || sourceLabel || "Live feed").trim();
            const date = String(row.date || new Date().toISOString().split("T")[0]).trim();

            if (type === "generic") {
                // Compare like with like: both sides converted to two-party
                // margin so an undecided-heavy poll is not read as a swing.
                const feedMargin = ENGINE.twoPartyMargin(dem, rep);
                const baseline = window.ForecastData.genericBallotBaseline;
                const baseMargin = ENGINE.twoPartyMargin(baseline.dem, baseline.rep);
                genericShift = Math.max(-10, Math.min(10, feedMargin - baseMargin));
                return;
            }

            const target = String(
                type === "house" ? (row.district || row.state || "") : (row.state || "")
            ).trim().toUpperCase();
            if (!target) return;

            parsed.push({ type, target, pollster, date, dem, rep });
        });

        return { parsed, genericShift };
    }

    function ingestRows(rows, sourceLabel) {
        const { parsed, genericShift } = parsePollRows(rows, sourceLabel);

        const senateTargets = new Set(window.ForecastData.senateBaselineData.map(r => r.state));
        const houseTargets = new Set(window.ForecastData.houseBaselineData.map(r => r.district));
        const matched = parsed.filter(p =>
            (p.type === "senate" && senateTargets.has(p.target)) ||
            (p.type === "house" && houseTargets.has(p.target))
        );

        // Replace rather than accumulate, so re-ingesting is idempotent.
        importedPolls = matched;
        feedMeta = { source: sourceLabel, rowCount: matched.length, newestDate: null };

        if (genericShift !== null) {
            genericBallotShift = genericShift;
            elements.genericSlider.value = genericShift.toFixed(1);
            setSliderDisplay(genericShift);
        }

        rebuildActiveData();
        updateVintageStrip();
        return matched.length + (genericShift !== null ? 1 : 0);
    }

    function parseCsv(csvText) {
        return new Promise((resolve, reject) => {
            Papa.parse(csvText, {
                header: true,
                skipEmptyLines: true,
                complete: results => resolve(results.data),
                error: err => reject(err)
            });
        });
    }

    elements.apiFetchBtn.addEventListener("click", async () => {
        const url = elements.apiUrlInput.value.trim();
        if (!url) return;

        const originalLabel = elements.apiFetchBtn.textContent;
        elements.apiFetchBtn.disabled = true;
        elements.apiFetchBtn.innerHTML = '<span class="spinner"></span> Parsing…';
        elements.apiStatusDot.className = "status-indicator warning";
        elements.apiStatusText.textContent = "Fetching raw data…";

        try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const count = ingestRows(await parseCsv(await res.text()), "Ingested feed");

            if (count > 0) {
                elements.apiStatusDot.className = "status-indicator success";
                elements.apiStatusText.textContent = `Merged ${count} rows from the feed.`;
                runModelSimulation();
            } else {
                elements.apiStatusDot.className = "status-indicator warning";
                elements.apiStatusText.textContent =
                    "Parsed the file but matched no known race. Check the state/district column.";
            }
        } catch (err) {
            console.error(err);
            elements.apiStatusDot.className = "status-indicator error";
            elements.apiStatusText.textContent = `Fetch failed: ${err.message}. Keeping current data.`;
        } finally {
            elements.apiFetchBtn.disabled = false;
            elements.apiFetchBtn.textContent = originalLabel || "Ingest Feed";
        }
    });

    async function loadAutomatedFeed() {
        try {
            const res = await fetch("./polls.csv");
            if (!res.ok) throw new Error("polls.csv not found");
            const count = ingestRows(await parseCsv(await res.text()), "polls.csv");
            elements.apiStatusDot.className = "status-indicator success";
            elements.apiStatusText.textContent = `Local feed connected (${count} rows).`;
        } catch (err) {
            console.warn(`Automated feed unavailable: ${err.message}`);
            elements.apiStatusDot.className = "status-indicator warning";
            elements.apiStatusText.textContent = "No local feed — running on baselines.";
            updateVintageStrip();
        }
        runModelSimulation();
    }

    /* -------------------------------------------------------------- *
     * 15. Charts
     * -------------------------------------------------------------- */

    // Chart.js paints to a canvas, where `var(--color-dem)` is not a colour -
    // the old config passed CSS custom properties straight through and every
    // border and axis label silently fell back to Chart.js defaults.
    const theme = (() => {
        const styles = getComputedStyle(document.documentElement);
        const read = (name, fallback) => (styles.getPropertyValue(name).trim() || fallback);
        return {
            dem: read("--color-dem", "#3b82f6"),
            rep: read("--color-rep", "#ef4444"),
            tossup: read("--color-tossup", "#f59e0b"),
            textSecondary: read("--text-secondary", "#9ca3af"),
            grid: "rgba(255, 255, 255, 0.06)"
        };
    })();

    const withAlpha = (hex, alpha) => {
        const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim());
        if (!m) return hex;
        return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
    };

    /**
     * Picks a seat range covering `coverage` of the simulations.
     *
     * The old charts hard-coded 40-65 Senate seats and 195-240 House seats. With
     * the slider pushed to a wave, three quarters of the House simulations fell
     * outside that window and simply vanished from the histogram.
     */
    function windowFor(counts, offset, coverage = 0.995) {
        const total = counts.reduce((a, b) => a + b, 0);
        if (total === 0) return { lo: offset, hi: offset };

        let peak = 0;
        for (let i = 1; i < counts.length; i++) if (counts[i] > counts[peak]) peak = i;

        let lo = peak;
        let hi = peak;
        let covered = counts[peak];
        const target = total * coverage;
        while (covered < target && (lo > 0 || hi < counts.length - 1)) {
            const left = lo > 0 ? counts[lo - 1] : -1;
            const right = hi < counts.length - 1 ? counts[hi + 1] : -1;
            if (right >= left) { hi++; covered += counts[hi]; }
            else { lo--; covered += counts[lo]; }
        }
        return { lo: lo + offset, hi: hi + offset };
    }

    // Dashed line marking the majority threshold.
    const majorityLinePlugin = {
        id: "majorityLine",
        afterDatasetsDraw(chart, _args, opts) {
            const index = chart.data.labels.indexOf(String(opts.seats));
            if (index === -1) return;
            const x = chart.scales.x.getPixelForValue(index);
            const { top, bottom } = chart.chartArea;
            const ctx = chart.ctx;
            ctx.save();
            ctx.setLineDash([4, 4]);
            ctx.strokeStyle = "rgba(255,255,255,0.45)";
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(x, top);
            ctx.lineTo(x, bottom);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = "rgba(255,255,255,0.7)";
            ctx.font = "600 11px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.fillText(`${opts.seats} = majority`, x, top - 2);
            ctx.restore();
        }
    };

    function baseChartOptions(majoritySeats) {
        return {
            responsive: true,
            maintainAspectRatio: false,
            animation: { duration: 250 },
            layout: { padding: { top: 16 } },
            plugins: {
                legend: { display: false },
                majorityLine: { seats: majoritySeats },
                tooltip: {
                    backgroundColor: "rgba(15, 23, 42, 0.95)",
                    titleColor: "#fff",
                    bodyColor: "#e5e7eb",
                    borderColor: "rgba(255, 255, 255, 0.12)",
                    borderWidth: 1,
                    callbacks: {
                        title: items => `${items[0].label} Democratic seats`,
                        label: item => {
                            const total = item.dataset.data.reduce((a, b) => a + b, 0);
                            const pct = total ? (item.raw / total) * 100 : 0;
                            return `${item.raw.toLocaleString()} simulations (${pct.toFixed(1)}% of shown)`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    grid: { color: theme.grid },
                    ticks: {
                        color: theme.textSecondary,
                        autoSkip: true,
                        maxRotation: 0,
                        font: { family: "'JetBrains Mono', monospace", size: 10 }
                    }
                },
                y: {
                    grid: { color: theme.grid },
                    ticks: { color: theme.textSecondary, font: { size: 10 } },
                    title: { display: true, text: "Simulations", color: theme.textSecondary }
                }
            }
        };
    }

    function buildHistogram(canvasId, existing, chamber, majoritySeats, colorFor) {
        const { lo, hi } = windowFor(chamber.counts, chamber.countsOffset);
        const labels = [];
        const data = [];
        for (let s = lo; s <= hi; s++) {
            labels.push(String(s));
            data.push(chamber.counts[s - chamber.countsOffset] || 0);
        }

        const canvas = document.getElementById(canvasId);
        if (!canvas) return existing;

        // Reuse the instance where possible; destroying and rebuilding on every
        // slider tick is what made the simulator tab flicker.
        if (existing && existing.data.labels.length === labels.length) {
            existing.data.labels = labels;
            existing.data.datasets[0].data = data;
            existing.data.datasets[0].backgroundColor = labels.map(l => withAlpha(colorFor(+l), 0.45));
            existing.data.datasets[0].borderColor = labels.map(l => colorFor(+l));
            existing.options.plugins.majorityLine.seats = majoritySeats;
            existing.update("none");
            return existing;
        }

        if (existing) existing.destroy();
        return new Chart(canvas.getContext("2d"), {
            type: "bar",
            data: {
                labels,
                datasets: [{
                    label: "Simulations",
                    data,
                    backgroundColor: labels.map(l => withAlpha(colorFor(+l), 0.45)),
                    borderColor: labels.map(l => colorFor(+l)),
                    borderWidth: 1,
                    borderRadius: 3,
                    categoryPercentage: 0.98,
                    barPercentage: 0.98
                }]
            },
            options: baseChartOptions(majoritySeats),
            plugins: [majorityLinePlugin]
        });
    }

    function renderCharts() {
        if (!lastSimResult) return;
        if (document.getElementById("tab-simulator").classList.contains("hidden")) return;

        senateChartInstance = buildHistogram(
            "senateChart", senateChartInstance, lastSimResult.senate, CONFIG.SENATE_MAJORITY,
            seats => seats >= CONFIG.SENATE_MAJORITY ? theme.dem : seats === 50 ? theme.tossup : theme.rep
        );

        houseChartInstance = buildHistogram(
            "houseChart", houseChartInstance, lastSimResult.house, CONFIG.HOUSE_MAJORITY,
            seats => seats >= CONFIG.HOUSE_MAJORITY ? theme.dem : theme.rep
        );
    }

    /* -------------------------------------------------------------- *
     * 16. Kickoff
     * -------------------------------------------------------------- */

    rebuildActiveData();
    populateFormSelects();
    bindMapInteractions();
    setSliderDisplay(0);
    loadAutomatedFeed();
});
