/* globals document, window, pryv, Plotly */
'use strict';

// Platform used when the page address names none (`pryvServiceInfoUrl` query parameter)
const DEFAULT_SERVICE_INFO_URL = 'https://reg.pryv.me/service/info';
const APP_ID = 'poc-plotly';
const EVENTS_LIMIT = 10000; // most recent events loaded at start

const PULL_SERIES_MS = 100; // HF series polling interval while points arrive
const PULL_SERIES_IF_EMPTY_MS = 1000; // HF series polling interval when idle
const LIVE_STEP_MS = 30 * 1000; // the live window moves by steps of 30 seconds
const DEFAULT_LIVE_RANGE_MIN = 5;

// time range buttons above each plot
const selectorOptions = {
  buttons: [
    { step: 'hour', stepmode: 'backward', count: 1, label: '1h' },
    { step: 'day', stepmode: 'backward', count: 1, label: '1d' },
    { step: 'month', stepmode: 'backward', count: 1, label: '1m' },
    { step: 'month', stepmode: 'backward', count: 6, label: '6m' },
    { step: 'year', stepmode: 'backward', count: 1, label: '1y' },
    { step: 'all' }
  ]
};

const container = document.getElementById('pryvGraphs');
const followLive = document.getElementById('follow-live');
const queryParams = pryv.utils.getQueryParamsFromURL(window.location.href);

// --- state (reset on each sign-in / sign-out)

let serviceInfoUrl = null;
let service = null; // pryv.Service returned by the sign-in setup
let connection = null;
let monitor = null;
let session = 0; // incremented on reset: async work of a previous session stops
let loading = false; // true while the monitor loads the initial events
let pending = []; // events waiting to be plotted
let flushTimer = null;
let numericalTypes = null; // event types definitions of the platform (`types` of flat.json)
let typeExtras = {}; // event types extras (symbols)
let noHF = false; // the platform does not serve HF series
let streamsById = {};
let presets = {}; // `clientData['poc-plotly']` of the streams, by trace key
let traces = {};
let plots = {};
let lastX = 0; // most recent point plotted (ms)
let lastLiveX = 0;

let liveRange = parseFloat(queryParams.liverange) || 0; // minutes, 0: do not follow
followLive.checked = liveRange > 0;
followLive.addEventListener('change', function () {
  liveRange = followLive.checked ? (parseFloat(queryParams.liverange) || DEFAULT_LIVE_RANGE_MIN) : 0;
  lastLiveX = 0;
  if (liveRange) {
    followLiveFeed();
  } else {
    Object.values(plots).forEach(function (plot) {
      queue(plot, function () { return Plotly.relayout(plot.div, { 'xaxis.autorange': true }); });
    });
  }
});

// --- start

const authSettings = {
  spanButtonID: 'pryv-button',
  onStateChange: onAuthStateChange,
  authRequest: { // see https://pryv.github.io/reference/#auth-request
    requestingAppId: APP_ID,
    requestedPermissions: [{ streamId: '*', level: 'read' }],
    clientData: {
      'app-web-auth:description': {
        type: 'note/txt',
        content: 'Plots the numerical data of your account in real time (read only).'
      }
    }
  }
};

(async function main () {
  setBusy(false);
  const apiEndpoint = queryParams.pryvApiEndpoint;
  if (apiEndpoint) { // viewer link: no sign-in
    if (!pryv.utils.isHttpUrl(apiEndpoint, '')) {
      setStatus('pryvApiEndpoint is not an http(s) URL');
      return;
    }
    document.getElementById('pryv-button').style.display = 'none';
    await showConnection(new pryv.Connection(apiEndpoint));
    return;
  }
  serviceInfoUrl = pryv.Browser.serviceInfoFromUrl() || DEFAULT_SERVICE_INFO_URL;
  try {
    service = await pryv.Auth.setupAuth(authSettings, serviceInfoUrl);
  } catch (e) {
    setStatus('Cannot reach the platform at ' + serviceInfoUrl + ': ' + (e.message || e));
  }
})();

async function onAuthStateChange (state) {
  const AuthStates = pryv.Auth.AuthStates;
  switch (state.status) {
    case AuthStates.AUTHORIZED:
      try {
        // a fresh sign-in hands a key; a stored sign-in hands the API endpoint
        const conn = state.key
          ? (service ? await service.connectFromKey(state.key) : await pryv.connectFromKey(state.key, serviceInfoUrl))
          : new pryv.Connection(state.apiEndpoint);
        await showConnection(conn);
      } catch (e) {
        setStatus('Sign-in failed: ' + (e.message || e));
      }
      break;
    case AuthStates.INITIALIZED:
    case AuthStates.SIGNOUT:
    case AuthStates.SWITCHING:
      resetPlots();
      break;
    case AuthStates.ERROR:
      setStatus(state.message || 'Error');
      break;
  }
}

// --- monitoring

async function showConnection (conn) {
  resetPlots();
  const mySession = session;
  connection = conn;
  setBusy(true);
  setStatus('Loading...');
  showShareLink(conn);
  try {
    await loadPlatformInfo(conn);
  } catch (e) {
    console.warn('Cannot load the platform information, plotting numbers only', e);
  }
  if (mySession !== session) return;

  loading = true;
  const m = new pryv.Monitor(conn, { limit: EVENTS_LIMIT })
    .on(pryv.Monitor.Changes.STREAMS, function (streams) { // the streams.get `streams` array
      if (m === monitor) indexStreams(Array.isArray(streams) ? streams : streams.streams);
    })
    .on(pryv.Monitor.Changes.EVENT, function (event) {
      if (m === monitor) queueEvent(event);
    })
    .on(pryv.Monitor.Changes.ERROR, function (error) {
      console.warn('Monitor error:', error);
    })
    .addUpdateMethod(new pryv.Monitor.UpdateMethod.Socket());
  monitor = m;
  try {
    await m.start();
    setStatus('');
  } catch (e) {
    setStatus('Cannot load the data: ' + (e.message || e));
  }
  if (m !== monitor) { // reset while starting
    try { m.stop(); } catch (e) { /* already stopped */ }
    return;
  }
  loading = false;
  setBusy(false);
  flush();
}

async function loadPlatformInfo (conn) {
  const info = await conn.service.info();
  noHF = !!(info.features && info.features.noHF);
  if (!info.eventTypes) return;
  const res = await fetch(info.eventTypes);
  const flat = await res.json();
  numericalTypes = flat.types || null;
  typeExtras = flat.extras || {};
}

function isNumerical (type, content) {
  if (numericalTypes && numericalTypes[type]) return numericalTypes[type].type === 'number';
  return typeof content === 'number';
}

function indexStreams (streams) {
  streamsById = {};
  (function walk (list, parent) {
    (list || []).forEach(function (stream) {
      streamsById[stream.id] = { stream, parent };
      const settings = stream.clientData && stream.clientData['poc-plotly'];
      if (settings && typeof settings === 'object') {
        Object.keys(settings).forEach(function (eventType) {
          presets[stream.id + '_' + eventType] = settings[eventType];
        });
      }
      walk(stream.children, stream);
    });
  })(streams, null);
}

function streamPath (streamId) {
  const names = [];
  let entry = streamsById[streamId];
  if (!entry) return streamId;
  while (entry) {
    names.unshift(entry.stream.name);
    entry = entry.parent ? streamsById[entry.parent.id] : null;
  }
  return names.join('/');
}

function queueEvent (event) {
  pending.push(event);
  if (loading || flushTimer) return; // the initial load is flushed once complete
  flushTimer = setTimeout(flush, 50);
}

function flush () {
  flushTimer = null;
  const events = pending;
  pending = [];
  events.sort(function (a, b) { return a.time - b.time; });
  const touched = new Set();
  events.forEach(function (event) { processEvent(event, touched); });
  touched.forEach(function (traceKey) { drawTrace(traces[traceKey]); });
  followLiveFeed();
}

function processEvent (event, touched) {
  if (event.trashed || event.deleted) return;
  let type = event.type;
  let isHF = false;
  if (type.startsWith('series:')) { // HF events: plotted with the events of the same type
    type = type.substring('series:'.length);
    isHF = true;
  }
  const streamIds = event.streamIds || (event.streamId ? [event.streamId] : []);
  streamIds.forEach(function (streamId) {
    const traceKey = streamId + '_' + type;
    let trace = traces[traceKey];
    if (!trace) {
      const preset = presets[traceKey];
      if ((preset && preset.ignore) || !isNumerical(type, isHF ? 0 : event.content)) {
        traces[traceKey] = { ignore: true };
        return;
      }
      trace = createTrace(streamId, type);
    }
    if (trace.ignore) return;

    if (isHF) {
      watchSeries(traceKey, event);
      return;
    }
    if (trace.gaps && trace.last != null && (event.time - trace.last) > trace.gaps) {
      // break the line: no point during more than `gaps` seconds
      trace.pendingX.push(dateString((trace.last + 1) * 1000));
      trace.pendingY.push(null);
    }
    addPoint(trace, event.time, event.content);
    touched.add(traceKey);
  });
}

/**
 * Add a point to a trace if it is after the last one (seconds)
 */
function addPoint (trace, time, value) {
  if (typeof value !== 'number' || !isFinite(value)) return;
  if (trace.last != null && time <= trace.last) return;
  trace.last = time;
  const ms = time * 1000;
  if (ms > lastX) lastX = ms;
  trace.pendingX.push(dateString(ms));
  trace.pendingY.push(value);
}

// --- HF series (`series:*` events)

function watchSeries (traceKey, event) {
  if (noHF) {
    console.info('This platform does not serve HF series, ignoring event ' + event.id);
    return;
  }
  const trace = traces[traceKey];
  if (trace.hfEvent && trace.hfEvent.time >= event.time) return; // only the most recent one is followed
  trace.hfEvent = event;
  if (!trace.pulling) {
    trace.pulling = true;
    pullSeries(traceKey, session);
  }
}

async function pullSeries (traceKey, mySession) {
  const trace = traces[traceKey];
  if (mySession !== session || !trace) return;
  const event = trace.hfEvent;
  let nextPullIn = PULL_SERIES_IF_EMPTY_MS;
  try {
    const query = {};
    if (trace.last != null && trace.last > event.time) query.fromDeltaTime = trace.last - event.time;
    const res = await connection.get('events/' + event.id + '/series', query);
    if (mySession !== session) return;
    const fields = res.fields || [];
    const iTime = fields.indexOf('deltaTime');
    const iValue = fields.indexOf('value');
    if (res.points && res.points.length > 0 && iTime >= 0 && iValue >= 0) {
      res.points.forEach(function (point) {
        addPoint(trace, event.time + point[iTime], point[iValue]);
      });
      nextPullIn = PULL_SERIES_MS;
      drawTrace(trace);
      followLiveFeed();
    }
  } catch (e) {
    console.warn('Cannot read series of event ' + event.id, e);
  }
  setTimeout(function () { pullSeries(traceKey, mySession); }, nextPullIn);
}

// --- plots

/**
 * Plotly calls of a plot run one after the other
 */
function queue (plot, fn) {
  plot.queue = plot.queue.then(fn).catch(function (e) { console.warn('Plotly:', e); });
}

function createTrace (streamId, type) {
  const traceKey = streamId + '_' + type;
  const preset = presets[traceKey] || {};
  const extra = typeExtras[type] || {};
  const titleY = preset.titleY || extra.symbol || type;
  const plotKey = preset.plotKey || traceKey;

  let plot = plots[plotKey];
  if (!plot) {
    const div = document.createElement('div');
    div.className = 'plot';
    container.appendChild(div);
    plot = plots[plotKey] = { div, axes: 0, traces: 0, queue: Promise.resolve() };
    const layout = {
      title: { text: escapeText(preset.plotKey || streamPath(streamId)) },
      showlegend: true,
      xaxis: {
        type: 'date',
        title: { text: 'Time' },
        rangeselector: selectorOptions
      },
      yaxis: { title: { text: escapeText(titleY) }, side: 'left' }
    };
    if (liveRange && lastLiveX) layout.xaxis.range = liveWindow(); // same window as the other plots
    queue(plot, function () { return Plotly.newPlot(div, [], layout, { responsive: true }); });
  }

  // one Y axis per trace, the next ones on the right
  const num = ++plot.axes;
  const data = Object.assign({
    type: 'scatter',
    mode: 'lines+markers',
    name: escapeText(streamPath(streamId) + ' (' + titleY + ')'),
    x: [],
    y: []
  }, preset.trace || {});
  if (num > 1) {
    const update = {};
    update['yaxis' + num] = {
      title: { text: escapeText(titleY) },
      overlaying: 'y',
      tickmode: 'auto', // own ticks (Plotly 4 syncs overlaying axes by default)
      side: 'right',
      anchor: 'free',
      position: 1 - (num - 2) * 0.06
    };
    update['xaxis.domain'] = [0, 1 - (num - 1) * 0.06];
    queue(plot, function () { return Plotly.relayout(plot.div, update); });
    data.yaxis = 'y' + num;
  }
  queue(plot, function () { return Plotly.addTraces(plot.div, [data]); });

  const trace = traces[traceKey] = {
    plotKey,
    index: plot.traces++,
    last: null,
    gaps: preset.gaps || null,
    pendingX: [],
    pendingY: []
  };
  return trace;
}

function drawTrace (trace) {
  if (!trace || !trace.pendingX.length) return;
  const plot = plots[trace.plotKey];
  const update = { x: [trace.pendingX], y: [trace.pendingY] };
  trace.pendingX = [];
  trace.pendingY = [];
  queue(plot, function () { return Plotly.extendTraces(plot.div, update, [trace.index]); });
}

function followLiveFeed () {
  if (!liveRange || !lastX || lastX <= lastLiveX + LIVE_STEP_MS) return;
  lastLiveX = lastX;
  const range = liveWindow();
  Object.values(plots).forEach(function (plot) {
    queue(plot, function () { return Plotly.relayout(plot.div, { 'xaxis.range': range }); });
  });
}

function liveWindow () {
  return [dateString(lastLiveX - liveRange * 60 * 1000), dateString(lastLiveX + LIVE_STEP_MS)];
}

function resetPlots () {
  session++;
  if (monitor) {
    try { monitor.stop(); } catch (e) { /* still starting: stopped by showConnection() */ }
    monitor = null;
  }
  Object.values(plots).forEach(function (plot) { Plotly.purge(plot.div); });
  container.replaceChildren();
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  connection = null;
  loading = false;
  pending = [];
  streamsById = {};
  presets = {};
  traces = {};
  plots = {};
  lastX = 0;
  lastLiveX = 0;
  document.getElementById('sharing').style.display = 'none';
  setBusy(false);
}

// --- page

/**
 * Link opening this page on the same data without sign-in
 */
function showShareLink (conn) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('pryvApiEndpoint', conn.apiEndpoint);
  if (queryParams.liverange) url.searchParams.set('liverange', queryParams.liverange);
  const link = document.getElementById('sharelink');
  link.textContent = url.href;
  link.href = url.href;
  document.getElementById('sharing').style.display = '';
}

function setBusy (busy) {
  document.getElementById('loading').style.display = busy ? 'block' : 'none';
  document.getElementById('logo-pryv').style.display = busy ? 'none' : 'block';
}

function setStatus (text) {
  document.getElementById('status').textContent = text;
}

/**
 * Plotly renders a subset of HTML in texts: stream names are shown as typed
 */
function escapeText (text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Local time string: Plotly date axes show times as given
 */
function dateString (ms) {
  const tzOffset = (new Date(ms)).getTimezoneOffset() * 60000;
  const localISOTime = (new Date(ms - tzOffset)).toISOString().slice(0, -1);
  return localISOTime.substring(0, 10) + ' ' + localISOTime.substring(11);
}
