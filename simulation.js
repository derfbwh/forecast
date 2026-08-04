/**
 * 2026 US House & Senate Forecast Model - Monte Carlo Simulation Engine (v2)
 *
 * Everything in this engine is expressed in TWO-PARTY MARGIN POINTS (Dem - Rep).
 * Positive = Democratic advantage. Working in margin space (rather than shifting
 * each party's raw poll share up and down independently) avoids double-counting
 * every shift, and makes the undecided share irrelevant: a 45/41 poll and a
 * 52/48 poll both describe the same D+4.5 two-party race.
 */

const FORECAST_CONFIG = {
    SIM_COUNT: 20000,

    // Fixed seed => "common random numbers". Identical inputs give identical
    // output, so dragging the generic-ballot slider produces a smooth monotone
    // response instead of re-rolling the dice (and the numbers) on every pixel.
    RNG_SEED: 20261103,

    ELECTION_DATE: "2026-11-03T00:00:00",

    SENATE_SEATS: 100,
    SENATE_MAJORITY: 51,
    HOUSE_SEATS: 435,
    HOUSE_MAJORITY: 218,

    // The Vice President breaks 50-50 ties. JD Vance (R) holds the chair in the
    // 120th Congress, so a 50-50 Senate is Republican control.
    VP_TIEBREAK_PARTY: "R",

    // 65 Senate seats are not on the ballot in 2026.
    SENATE_NOT_UP: { dem: 34, rep: 31 },

    // 405 House seats outside the modelled battlegrounds.
    HOUSE_NON_BATTLEGROUND: { dem: 200, rep: 205 },

    // Standard deviations of the correlated error terms, in margin points, as of
    // election eve. They are inflated by TIME_FACTOR the further out we are.
    ERROR_SCALE: {
        national: 3.0,       // nationwide polling miss (2016/2020-style)
        regional: 1.2,       // shared regional miss on top of the national one
        senateState: 2.6,    // state-specific residual
        houseDistrict: 3.2,  // district polling is thinner => noisier
        houseSafeSeat: 2.4   // residual on non-battleground seats
    },

    // Degrees of freedom for the Student-t national error. Real polling misses
    // have fatter tails than a Gaussian; df=6 keeps the heavy shoulders. The
    // clamp then caps the draw at a number of standard deviations, because an
    // unbounded t-tail produces national swings (30+ margin points) that have
    // never happened and that dragged the seat histogram into fantasy.
    NATIONAL_ERROR_DF: 6,
    NATIONAL_ERROR_CLAMP_SD: 3.5,

    // Fundamentals: the President's party has lost House seats in 19 of the last
    // 21 midterms. Expressed as a margin bonus for the out-party (Democrats in
    // 2026), decaying as real polling takes over.
    MIDTERM_MARGIN_SWING: 4.4,

    // Personal-vote bonus, in margin points, for the incumbent party.
    INCUMBENCY_MARGIN: { elected: 3.0, appointed: 1.0, open: 0.0 },

    // How much a Cook-style PVI point is worth in margin points.
    PVI_TO_MARGIN: 2.0,

    // Weight placed on polling vs. fundamentals. Rises as election day nears.
    POLL_WEIGHT: { floor: 0.35, ceiling: 0.85, horizonDays: 240 }
};

/* ------------------------------------------------------------------ *
 * Deterministic RNG (mulberry32) + distribution helpers
 * ------------------------------------------------------------------ */

function createRng(seed) {
    let a = seed >>> 0;
    return function next() {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Standard-normal source. Box-Muller produces two independent draws per pair of
 * uniforms; the previous version threw the sine half away, doubling the cost of
 * every draw in the hot loop. This keeps the spare.
 */
function createNormalSource(rng) {
    let spare = null;
    return function normal(stdDev = 1) {
        if (spare !== null) {
            const value = spare;
            spare = null;
            return value * stdDev;
        }
        let u = 0, v = 0;
        while (u === 0) u = rng();
        while (v === 0) v = rng();
        const radius = Math.sqrt(-2.0 * Math.log(u));
        const angle = 2.0 * Math.PI * v;
        spare = radius * Math.sin(angle);
        return radius * Math.cos(angle) * stdDev;
    };
}

// Abramowitz & Stegun 7.1.26 - max absolute error 1.5e-7, plenty for seat counts.
function erf(x) {
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592)
        * t * Math.exp(-ax * ax);
    return sign * y;
}

function normalCdf(z) {
    return 0.5 * (1 + erf(z / Math.SQRT2));
}

/**
 * Student-t draw, scaled so the result has the requested standard deviation.
 * Used for the national error so tail scenarios stay plausible.
 */
function randomStudentT(normal, stdDev, df) {
    const z = normal(1);
    // Chi-square(df) as a sum of squared normals (df is small, so this is cheap).
    let chi2 = 0;
    for (let i = 0; i < df; i++) {
        const n = normal(1);
        chi2 += n * n;
    }
    const t = z / Math.sqrt(chi2 / df);
    // Var(t) = df/(df-2); rescale so the output sd matches stdDev.
    const value = t * stdDev * Math.sqrt((df - 2) / df);
    const limit = stdDev * FORECAST_CONFIG.NATIONAL_ERROR_CLAMP_SD;
    return value > limit ? limit : (value < -limit ? -limit : value);
}

/* ------------------------------------------------------------------ *
 * Calendar & geography
 * ------------------------------------------------------------------ */

function getDaysUntilElection() {
    const electionDate = new Date(FORECAST_CONFIG.ELECTION_DATE);
    const diffTime = electionDate - new Date();
    return Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
}

function getMillisecondsUntilElection() {
    return Math.max(0, new Date(FORECAST_CONFIG.ELECTION_DATE) - new Date());
}

// Five regions for correlated polling error. The previous version filed
// California, Alaska, Montana and Arizona under "northeast", which meant a
// polling miss in Maine moved Wyoming by the same amount.
const REGIONS = {
    northeast: ["ME", "NH", "VT", "MA", "RI", "CT", "NY", "NJ", "PA"],
    midwest:   ["OH", "MI", "IN", "IL", "WI", "MN", "IA", "MO", "ND", "SD", "NE", "KS"],
    south:     ["DE", "MD", "VA", "WV", "NC", "SC", "GA", "FL", "KY", "TN", "AL", "MS", "AR", "LA", "OK", "TX"],
    mountain:  ["MT", "ID", "WY", "NV", "UT", "CO", "AZ", "NM"],
    pacific:   ["WA", "OR", "CA", "AK", "HI"]
};

const STATE_TO_REGION = (() => {
    const map = {};
    Object.keys(REGIONS).forEach(region => {
        REGIONS[region].forEach(state => { map[state] = region; });
    });
    return map;
})();

function getStateRegion(stateAbbr) {
    return STATE_TO_REGION[stateAbbr] || "midwest";
}

/* ------------------------------------------------------------------ *
 * Race preparation
 * ------------------------------------------------------------------ */

/**
 * Two-party margin (D - R) implied by a pair of raw poll shares.
 * Undecideds are allocated proportionally, which is what a head-to-head
 * comparison needs.
 */
function twoPartyMargin(demPct, repPct) {
    const total = demPct + repPct;
    if (!(total > 0)) return 0;
    return (100 * (demPct - repPct)) / total;
}

function classifyIncumbency(incumbent) {
    const text = (incumbent || "").toLowerCase();
    if (text.includes("open")) return "open";
    if (text.includes("appointed")) return "appointed";
    return "elected";
}

/**
 * Blends a race's polling with its fundamentals (PVI + midterm environment +
 * incumbency) into a single expected margin.
 *
 * The old model added `pvi * 0.4` to the Democrat AND subtracted it from the
 * Republican, so a PVI point moved the margin by 0.8 - on top of polls that
 * already priced the state's lean in. Here PVI feeds a prior that polling is
 * blended *against*, never stacked on top of.
 */
function buildRaceBaseline(race, opts) {
    const pollMargin = twoPartyMargin(race.demPoll, race.repPoll);

    const incumbency = classifyIncumbency(race.incumbent);
    let incumbentEdge = FORECAST_CONFIG.INCUMBENCY_MARGIN[incumbency];
    if (race.party === "R") incumbentEdge = -incumbentEdge;

    const priorMargin =
        race.pvi * FORECAST_CONFIG.PVI_TO_MARGIN +
        opts.midtermSwing +
        incumbentEdge;

    // Races carrying genuine recent polling lean harder on the polls.
    const pollWeight = Math.max(0, Math.min(1, opts.basePollWeight * (race.pollWeight ?? 1)));

    return {
        pollMargin,
        priorMargin,
        expectedMargin: pollWeight * pollMargin + (1 - pollWeight) * priorMargin,
        pollWeight
    };
}

/* ------------------------------------------------------------------ *
 * House seat-margin curve for non-battleground districts
 * ------------------------------------------------------------------ */

/**
 * The previous model moved safe seats with `Math.round(shift * 2.8)`, which is a
 * step function: it produced a comb-shaped histogram, never saturated, and let
 * the seat total run off the end of the chart until a hard clamp caught it.
 *
 * Instead, each of the 405 non-battleground seats gets a fixed baseline margin
 * drawn from a seat-vote curve. The gap around zero reflects the fact that the
 * genuinely close seats have already been pulled out into the battleground list.
 * A national swing then flips seats one at a time, which is smooth, bounded, and
 * saturates naturally in a wave.
 */
function buildSafeSeatMargins(counts) {
    const margins = [];
    const curve = (rank, total) => {
        const p = (rank + 0.5) / total;            // 0 = most marginal
        return 8 + 16 * Math.sqrt(p) + 60 * Math.pow(p, 3);
    };
    for (let i = 0; i < counts.dem; i++) margins.push(curve(i, counts.dem));
    for (let i = 0; i < counts.rep; i++) margins.push(-curve(i, counts.rep));
    return margins;
}

const SAFE_SEAT_MARGINS = buildSafeSeatMargins(FORECAST_CONFIG.HOUSE_NON_BATTLEGROUND);

/**
 * Drawing 405 independent district errors on every one of 20,000 simulations is
 * 8.1M normal draws - far too slow to run on a slider drag. Given the national
 * swing, those 405 seats are independent Bernoulli trials, so their sum is
 * Poisson-binomial and well approximated by a normal with the matching mean and
 * variance. This tabulates that mean/variance across the plausible swing range
 * once per forecast, leaving O(1) work per simulation.
 */
function buildSafeSeatTable(sd, options = {}) {
    const min = options.min ?? -45;
    const max = options.max ?? 45;
    const step = options.step ?? 0.25;
    const size = Math.round((max - min) / step) + 1;
    const mean = new Float64Array(size);
    const variance = new Float64Array(size);

    for (let i = 0; i < size; i++) {
        const swing = min + i * step;
        let m = 0;
        let v = 0;
        for (let s = 0; s < SAFE_SEAT_MARGINS.length; s++) {
            const p = normalCdf((SAFE_SEAT_MARGINS[s] + swing) / sd);
            m += p;
            v += p * (1 - p);
        }
        mean[i] = m;
        variance[i] = v;
    }

    const seatCount = SAFE_SEAT_MARGINS.length;
    return function safeSeatsFor(swing, normal) {
        const raw = (Math.min(max, Math.max(min, swing)) - min) / step;
        const lo = Math.floor(raw);
        const hi = Math.min(size - 1, lo + 1);
        const frac = raw - lo;
        const m = mean[lo] + (mean[hi] - mean[lo]) * frac;
        const v = variance[lo] + (variance[hi] - variance[lo]) * frac;
        const draw = Math.round(m + normal(Math.sqrt(v)));
        return draw < 0 ? 0 : (draw > seatCount ? seatCount : draw);
    };
}

/* ------------------------------------------------------------------ *
 * Result summarisation
 * ------------------------------------------------------------------ */

function summariseSeats(counts, min) {
    const total = counts.reduce((a, b) => a + b, 0);
    if (total === 0) return { mean: min, median: min, p10: min, p90: min, min, max: min, total: 0 };

    let sum = 0;
    let firstNonZero = -1;
    let lastNonZero = -1;
    for (let i = 0; i < counts.length; i++) {
        sum += counts[i] * (min + i);
        if (counts[i] > 0) {
            if (firstNonZero === -1) firstNonZero = i;
            lastNonZero = i;
        }
    }

    const quantile = q => {
        const target = total * q;
        let running = 0;
        for (let i = 0; i < counts.length; i++) {
            running += counts[i];
            if (running >= target) return min + i;
        }
        return min + counts.length - 1;
    };

    return {
        mean: sum / total,
        median: quantile(0.5),
        p10: quantile(0.10),
        p90: quantile(0.90),
        min: min + firstNonZero,
        max: min + lastNonZero,
        total
    };
}

function rateRace(demChance) {
    const repChance = 100 - demChance;
    if (demChance >= 95) return "Safe D";
    if (demChance >= 80) return "Likely D";
    if (demChance >= 60) return "Lean D";
    if (repChance >= 95) return "Safe R";
    if (repChance >= 80) return "Likely R";
    if (repChance >= 60) return "Lean R";
    return "Tossup";
}

/* ------------------------------------------------------------------ *
 * Main simulation
 * ------------------------------------------------------------------ */

/**
 * Runs the Monte Carlo forecast for the 2026 Senate and House.
 *
 * @param {Array}  activeSenatePolls   Senate races (state, pvi, demPoll, repPoll, ...)
 * @param {Array}  activeHousePolls    House battlegrounds (district, pvi, demPoll, repPoll, ...)
 * @param {number} genericBallotShift  User shift in TWO-PARTY MARGIN POINTS (positive = Dem)
 * @param {Object} [options]           { simCount, seed }
 */
function runMonteCarloForecast(activeSenatePolls, activeHousePolls, genericBallotShift = 0, options = {}) {
    const SIM_COUNT = options.simCount || FORECAST_CONFIG.SIM_COUNT;
    const rng = createRng(options.seed ?? FORECAST_CONFIG.RNG_SEED);
    const normal = createNormalSource(rng);
    const daysLeft = getDaysUntilElection();

    // Uncertainty grows with time to election; 1.0 on election eve.
    const timeFactor = Math.min(2.2, Math.sqrt(1 + daysLeft / 60));

    const scale = FORECAST_CONFIG.ERROR_SCALE;
    const sdNational = scale.national * timeFactor;
    const sdRegional = scale.regional * timeFactor;
    const sdSenateState = scale.senateState * timeFactor;
    const sdHouseDistrict = scale.houseDistrict * timeFactor;
    const sdHouseSafe = scale.houseSafeSeat * timeFactor;

    // Fundamentals fade as real polling accumulates.
    const pw = FORECAST_CONFIG.POLL_WEIGHT;
    const basePollWeight = Math.max(
        pw.floor,
        Math.min(pw.ceiling, pw.floor + (pw.ceiling - pw.floor) * (1 - Math.min(1, daysLeft / pw.horizonDays)))
    );
    const midtermSwing = FORECAST_CONFIG.MIDTERM_MARGIN_SWING * Math.min(1, daysLeft / 180);

    const baselineOpts = { basePollWeight, midtermSwing };

    // Pre-compute each race's expected margin once, outside the hot loop.
    const regionKeys = Object.keys(REGIONS);
    const senateRaces = activeSenatePolls.map(race => ({
        race,
        region: getStateRegion(race.state),
        regionIndex: regionKeys.indexOf(getStateRegion(race.state)),
        ...buildRaceBaseline(race, baselineOpts)
    }));
    const houseRaces = activeHousePolls.map(race => ({
        race,
        ...buildRaceBaseline(race, baselineOpts)
    }));

    // Histograms cover the full theoretical range so nothing is silently dropped.
    const SENATE_MIN = 0;
    const senateCounts = new Array(FORECAST_CONFIG.SENATE_SEATS + 1).fill(0);
    const HOUSE_MIN = 0;
    const houseCounts = new Array(FORECAST_CONFIG.HOUSE_SEATS + 1).fill(0);

    let demSenateWinCount = 0;
    let repSenateWinCount = 0;
    let tieSenateCount = 0;
    let demHouseWinCount = 0;

    const senateWins = senateRaces.map(() => 0);
    const houseWins = houseRaces.map(() => 0);

    // Tipping point: how often each state is the seat that delivers the majority.
    const tippingPointCounts = senateRaces.map(() => 0);
    const seatsNeeded = FORECAST_CONFIG.SENATE_MAJORITY - FORECAST_CONFIG.SENATE_NOT_UP.dem;
    const trackTippingPoint = seatsNeeded > 0 && seatsNeeded <= senateRaces.length;
    const marginBuffer = new Float64Array(senateRaces.length);
    const orderBuffer = new Int32Array(senateRaces.length);
    let tippingPointSamples = 0;

    const safeSeatsFor = buildSafeSeatTable(sdHouseSafe);
    const regionalErrors = new Float64Array(regionKeys.length);

    for (let sim = 0; sim < SIM_COUNT; sim++) {
        // --- 1. Correlated error draws -------------------------------------
        const nationalError = randomStudentT(normal, sdNational, FORECAST_CONFIG.NATIONAL_ERROR_DF);
        for (let r = 0; r < regionalErrors.length; r++) {
            regionalErrors[r] = normal(sdRegional);
        }
        const nationalSwing = nationalError + genericBallotShift;

        // --- 2. Senate ------------------------------------------------------
        let demSenateSeats = FORECAST_CONFIG.SENATE_NOT_UP.dem;

        for (let i = 0; i < senateRaces.length; i++) {
            const entry = senateRaces[i];
            const margin =
                entry.expectedMargin +
                nationalSwing +
                regionalErrors[entry.regionIndex] +
                normal(sdSenateState);

            marginBuffer[i] = margin;
            if (margin > 0) {
                demSenateSeats++;
                senateWins[i]++;
            }
        }

        senateCounts[demSenateSeats]++;
        if (demSenateSeats >= FORECAST_CONFIG.SENATE_MAJORITY) demSenateWinCount++;
        else if (demSenateSeats === 50) tieSenateCount++;
        else repSenateWinCount++;

        // Tipping point: rank this simulation's races from most to least
        // Democratic; the seat sitting exactly on the majority line decided the
        // chamber. Sampled on a stride - 1/4 of 20,000 draws is ample precision
        // for a diagnostic, and a full sort every simulation is not worth it.
        if (trackTippingPoint && (sim & 3) === 0) {
            for (let i = 0; i < senateRaces.length; i++) orderBuffer[i] = i;
            // Insertion sort, descending by margin. n=35 and already near-sorted
            // across simulations, so this beats a comparator-based sort.
            for (let i = 1; i < orderBuffer.length; i++) {
                const key = orderBuffer[i];
                const keyMargin = marginBuffer[key];
                let j = i - 1;
                while (j >= 0 && marginBuffer[orderBuffer[j]] < keyMargin) {
                    orderBuffer[j + 1] = orderBuffer[j];
                    j--;
                }
                orderBuffer[j + 1] = key;
            }
            tippingPointCounts[orderBuffer[seatsNeeded - 1]]++;
            tippingPointSamples++;
        }

        // --- 3. House battlegrounds ----------------------------------------
        let demHouseSeats = 0;
        for (let i = 0; i < houseRaces.length; i++) {
            const entry = houseRaces[i];
            const margin =
                entry.expectedMargin +
                nationalSwing +
                normal(sdHouseDistrict);

            if (margin > 0) {
                demHouseSeats++;
                houseWins[i]++;
            }
        }

        // --- 4. House non-battlegrounds via the seat-vote curve -------------
        demHouseSeats += safeSeatsFor(nationalSwing, normal);

        houseCounts[demHouseSeats]++;
        if (demHouseSeats >= FORECAST_CONFIG.HOUSE_MAJORITY) demHouseWinCount++;
    }

    // --- 5. Aggregate ------------------------------------------------------
    const senateStats = summariseSeats(senateCounts, SENATE_MIN);
    const houseStats = summariseSeats(houseCounts, HOUSE_MIN);

    const demSenateChance = (demSenateWinCount / SIM_COUNT) * 100;
    const tieSenateChance = (tieSenateCount / SIM_COUNT) * 100;
    // A 50-50 Senate is Republican control while the VP is a Republican.
    const repSenateChance = ((repSenateWinCount + tieSenateCount) / SIM_COUNT) * 100;
    const demHouseChance = (demHouseWinCount / SIM_COUNT) * 100;

    const senateRaceRates = senateRaces.map((entry, i) => {
        const demChance = (senateWins[i] / SIM_COUNT) * 100;
        return {
            state: entry.race.state,
            stateName: entry.race.stateName,
            incumbent: entry.race.incumbent,
            party: entry.race.party,
            demCandidate: entry.race.demCandidate,
            repCandidate: entry.race.repCandidate,
            pvi: entry.race.pvi,
            demChance,
            repChance: 100 - demChance,
            expectedMargin: entry.expectedMargin,
            pollMargin: entry.pollMargin,
            priorMargin: entry.priorMargin,
            pollWeight: entry.pollWeight,
            tippingPointChance: tippingPointSamples ? (tippingPointCounts[i] / tippingPointSamples) * 100 : 0,
            rating: rateRace(demChance)
        };
    });

    const houseRaceRates = houseRaces.map((entry, i) => {
        const demChance = (houseWins[i] / SIM_COUNT) * 100;
        return {
            district: entry.race.district,
            incumbent: entry.race.incumbent,
            party: entry.race.party,
            pvi: entry.race.pvi,
            demChance,
            repChance: 100 - demChance,
            expectedMargin: entry.expectedMargin,
            pollMargin: entry.pollMargin,
            priorMargin: entry.priorMargin,
            pollWeight: entry.pollWeight,
            rating: rateRace(demChance)
        };
    });

    const tippingPoint = senateRaceRates.reduce(
        (best, r) => (r.tippingPointChance > (best ? best.tippingPointChance : -1) ? r : best),
        null
    );

    // Pick the everyday-odds comparison closest to the underdog's chance.
    const underdogChance = Math.min(demSenateChance, repSenateChance);
    let upsetComparison = "rolling a standard six-sided die";
    let minDiff = Infinity;
    (window.ForecastData?.upsetComparisons || []).forEach(comp => {
        const diff = Math.abs((comp.minProb + comp.maxProb) / 2 - underdogChance);
        if (diff < minDiff) {
            minDiff = diff;
            upsetComparison = comp.text;
        }
    });

    return {
        senate: {
            demChance: demSenateChance,
            repChance: repSenateChance,
            tieChance: tieSenateChance,
            avgDem: Math.round(senateStats.mean),
            avgRep: FORECAST_CONFIG.SENATE_SEATS - Math.round(senateStats.mean),
            stats: senateStats,
            counts: senateCounts,
            countsOffset: SENATE_MIN,
            raceRates: senateRaceRates,
            tippingPoint,
            upsetComparison
        },
        house: {
            demChance: demHouseChance,
            repChance: 100 - demHouseChance,
            avgDem: Math.round(houseStats.mean),
            avgRep: FORECAST_CONFIG.HOUSE_SEATS - Math.round(houseStats.mean),
            stats: houseStats,
            counts: houseCounts,
            countsOffset: HOUSE_MIN,
            raceRates: houseRaceRates
        },
        simCount: SIM_COUNT,
        uncertaintyFactor: timeFactor,
        pollWeight: basePollWeight,
        midtermSwing,
        daysLeft
    };
}

window.ForecastEngine = {
    runMonteCarloForecast,
    getDaysUntilElection,
    getMillisecondsUntilElection,
    twoPartyMargin,
    rateRace,
    getStateRegion,
    CONFIG: FORECAST_CONFIG
};
