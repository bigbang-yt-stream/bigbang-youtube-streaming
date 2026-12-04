// Read public chart pages. Stop if human verification is required.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data/youtube-charts.json');
const STATUS = path.join(ROOT, 'data/youtube-chart-status.json');

const TARGETS = new Set([
  'BIGBANG', 'G-DRAGON', 'TAEYANG', 'DAESUNG'
]);

const CHARTS = [
  ['TopVideos', 'entries', 'music_videos_chart_title', 'Top Music Videos'],
  ['TopSongs', 'weeklyTopSongs', 'songs_chart_title', 'Top Songs'],
  ['TopArtists', 'weeklyTopArtists', 'artists_chart_title', 'Top Artists'],
];

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file + '.tmp',
    JSON.stringify(value, null, 2) + '\n'
  );
  fs.renameSync(file + '.tmp', file);
}

function readChartDOM() {
  const visible = el => el.getClientRects().length > 0;

  const period = [
    ...document.querySelectorAll('ytmc-top-banner [role="button"]')
  ]
    .filter(visible)
    .map(el => el.innerText.trim())
    .find(text => /\d{4}/.test(text));

  const rows = [
    ...document.querySelectorAll('ytmc-entry-row')
  ].map(row => {
    const text = selector =>
      row.querySelector(selector)?.textContent.trim() || '';

    const artists = [...row.querySelectorAll('.artistName')]
      .filter(visible)
      .map(el => el.textContent.trim());

    const metrics = [
      ...row.querySelectorAll('.data-table-container > .metric')
    ]
      .filter(el => !el.hasAttribute('hidden'))
      .map(el => el.textContent.trim());

    let videoId = '';

    if (!row.hasAttribute('is-artist-chart')) {
      const endpoint = JSON.parse(
        row.querySelector('#entity-title')
          ?.getAttribute('endpoint') || '{}'
      );

      if (endpoint.urlEndpoint?.url) {
        videoId = new URL(endpoint.urlEndpoint.url)
          .searchParams.get('v') || '';
      }
    }

    return {
      rank: Number(text('#rank')),
      previousRank: /^\d+$/.test(metrics[0])
        ? Number(metrics[0])
        : null,
      isNew: /^new$/i.test(text('#rank-trend')),
      title: row.hasAttribute('is-artist-chart')
        ? artists.join(', ')
        : text('#entity-title'),
      artists,
      videoId,
      viewCount: /^\d[\d,]*$/.test(metrics[2] || '')
        ? Number(metrics[2].replaceAll(',', ''))
        : null,
      thumbnail: row.querySelector('img#thumbnail')
        ?.getAttribute('src') || null,
    };
  });

  return { period, rows };
}

function validateChart(chart) {
  if (!chart.period || chart.rows.length !== 100) {
    throw new Error(
      'Incomplete chart: expected period and 100 rows.'
    );
  }

  chart.rows.forEach((row, i) => {
    if (
      row.rank !== i + 1 ||
      !row.title ||
      !row.artists.length ||
      !Number.isSafeInteger(row.viewCount) ||
      row.viewCount < 0
    ) {
      throw new Error(
        `Invalid chart row ${i + 1}; existing data preserved.`
      );
    }

    if (
      row.previousRank !== null &&
      (
        !Number.isInteger(row.previousRank) ||
        row.previousRank < 1 ||
        row.previousRank > 100
      )
    ) {
      throw new Error(`Invalid previous rank at ${i + 1}.`);
    }
  });
}

function selectTargets(chart, artistChart = false) {
  validateChart(chart);

  return chart.rows
    .filter(row =>
      row.artists.some(name => TARGETS.has(name.toUpperCase()))
    )
    .map(row => artistChart ? {
      rank: row.rank,
      previousRank: row.previousRank,
      isNew: row.isNew,
      name: row.title,
      channelId: '',
      viewCount: row.viewCount,
      thumbnail: row.thumbnail,
    } : row);
}

async function waitForChart(page, type, title) {
  const deadline = Date.now() + 45000;

  while (Date.now() < deadline) {
    const challenge = await page
      .locator('iframe[src*="recaptcha"][src*="bframe"]')
      .isVisible()
      .catch(() => false);

    if (challenge) {
      throw new Error(
        'Human verification required; existing data preserved.'
      );
    }

    const ready = await page.evaluate(({ type, title }) =>
      location.pathname === `/charts/${type}/kr/weekly` &&
      document.querySelectorAll('ytmc-entry-row').length === 100 &&
      document.title.includes(title),
      { type, title }
    );

    if (ready) {
      const first = await page.evaluate(readChartDOM);
      await page.waitForTimeout(500);
      const second = await page.evaluate(readChartDOM);

      if (JSON.stringify(first) === JSON.stringify(second)) {
        validateChart(second);
        return second;
      }
    }

    await page.waitForTimeout(500);
  }

  throw new Error(
    `Chart did not load: ${type}; existing data preserved.`
  );
}

async function main() {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  let page;

  try {
    page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      locale: 'en-US',
    });

    const response = await page.goto(
      'https://charts.youtube.com/charts/TopVideos/kr/weekly',
      {
        waitUntil: 'domcontentloaded',
        timeout: 45000,
      }
    );

    if (!response?.ok()) {
      throw new Error(
        `Official chart page HTTP ${response?.status()}`
      );
    }

    const next = {
      country: 'KR',
      chart: 'weekly-top-music-videos',
      source: 'YouTube Charts',
      chartPeriods: {},
    };

    let period;

    for (let i = 0; i < CHARTS.length; i++) {
      const [type, field, tab, title] = CHARTS[i];

      if (i) {
        await page.locator('#' + tab).click();
      }

      const chart = await waitForChart(page, type, title);

      if (period && period !== chart.period) {
        throw new Error(
          'Chart periods differ; existing data preserved.'
        );
      }

      period = chart.period;
      next.chartPeriods[field] = chart.period;
      next[field] = selectTargets(chart, type === 'TopArtists');

      console.log(
        `${type}: ${chart.rows.length} rows verified; ` +
        `${next[field].length} target entries; ${chart.period}`
      );
    }

    next.generatedAt = new Date().toISOString();
    atomicJson(DATA, next);

    atomicJson(STATUS, {
      status: 'ok',
      lastAttemptAt: next.generatedAt,
      chartPeriod: period,
    });

    console.log('Saved all three verified charts.');
  } catch (error) {
    fs.mkdirSync(path.join(ROOT, 'diagnostics'), {
      recursive: true,
    });

    if (page) {
      await page.screenshot({
        path: path.join(ROOT, 'diagnostics/chart-error.png'),
      }).catch(() => {});
    }

    throw error;
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    atomicJson(STATUS, {
      status: 'error',
      lastAttemptAt: new Date().toISOString(),
      message: error.message,
    });

    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  validateChart,
  selectTargets,
  readChartDOM,
  atomicJson,
};
