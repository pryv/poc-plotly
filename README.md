# PoC: Plotly

Basic web app to visualize Pryv data in real time using the [Plotly](https://plotly.com/javascript/) graph library.

The app loads any [numerical type](https://pryv.github.io/event-types/#numerical-types) of Pryv data and plots it in a separate graph per stream and data type. New data appears as soon as it is created, through the Socket.IO notifications of the Pryv.io API.

The app is published at [pryv.github.io/poc-plotly/](https://pryv.github.io/poc-plotly/).

It works with Pryv.io v2 platforms ([open-pryv.io](https://github.com/pryv/open-pryv.io), checked with 2.0.0-rc.107) and uses the [`pryv` JavaScript library](https://github.com/pryv/lib-js) 3.25.0 with its Socket.IO and Monitor add-ons.


## Usage

Open the page and sign in with the button: the app asks for a read access on all streams (`streamId: '*'`, level `read`). Once signed in it shows every numerical event of the account (the 10000 most recent at start), then follows the changes in real time.

### URL parameters

- `pryvServiceInfoUrl`: the service information URL of the platform to sign in to (see the [app guidelines](https://pryv.github.io/guides/app-guidelines/)). Default: Pryv Lab, `https://reg.pryv.me/service/info`. Example: `https://pryv.github.io/poc-plotly/?pryvServiceInfoUrl=https://reg.pryv.me/service/info`
- `pryvApiEndpoint`: an API endpoint with its token (`https://{token}@{host}/{path}`): the page shows that data with no sign-in.
- `liverange`: when set, the plots follow the live feed and show the last `liverange` minutes (the "Follow live feed" box, 5 minutes by default).

### Viewer link

Once signed in, the page shows a link that opens it on the same data with `pryvApiEndpoint`. The link carries the app's read token: anyone who has it can read all the data of the account until the access is deleted (for example from the account's app access management). Share it only with people who may read this data.

### Display parameters

Plotly display properties can be set per stream in its `clientData`, under the key `poc-plotly`, per event type. All fields are optional.

- `plotKey`: traces with the same `plotKey` are drawn on the same graph, titled with the `plotKey`.
- `titleY`: the title of the Y axis (default: the symbol of the event type, or the type).
- `ignore`: `true` to not plot this event type of this stream.
- `gaps`: a duration in seconds: when two consecutive points are further apart, the line is broken.
- `trace`: Plotly trace properties, see the [scatter trace reference](https://plotly.com/javascript/reference/scatter/).

Example:

```json
"clientData": {
  "poc-plotly": {
    "count/generic": {
      "plotKey": "Multiple",
      "titleY": "Z dimension",
      "ignore": false,
      "gaps": 3600,
      "trace": {
        "type": "scatter",
        "name": "Z",
        "mode": "lines",
        "connectgaps": false
      }
    }
  }
}
```

### `series:*` events (high frequency)

On platforms that serve [HF series](https://pryv.github.io/reference/#hf-events) (their service information has no `features.noHF`), `series:{type}` events are drawn with the events of `{type}` in the same stream. For example, `series:count/generic` points in stream `sampleStream` are drawn with the `count/generic` events of `sampleStream`.

- Each series event is read, but only the most recent one (highest `time`) is followed.
- Following is done by polling the API every 100 ms while points arrive, every second otherwise.
- Points are placed at the event's `time` plus their `deltaTime`.

To do:

- Display series events differently (maybe as marks).
- Fetch all the points of the series events before the last one.


## Run it locally

The app is static files (`index.html`, `index.js`, `css/`, `img/` and the bundled Pryv library): no build step. Serve the folder with any static web server, for example:

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

then open `http://localhost:8080/?pryvServiceInfoUrl=https://reg.pryv.me/service/info`, or with the service information URL of your own platform, such as `http://{core host}:{port}/reg/service/info` for a local open-pryv.io core.

An HTTPS page can only reach platforms served over HTTPS (the browser blocks calls to a plain HTTP core as mixed content), so use `localhost` for a plain HTTP core, and any HTTPS static server of your choice for an HTTPS platform.


## Pryv library

`pryv-socket.io-monitor.js` is the browser build of the [`pryv` library](https://github.com/pryv/lib-js) bundled with its Socket.IO and Monitor add-ons, version 3.25.0, as published on `https://api.pryv.com/lib-js/`. To update it:

```bash
curl -L -o pryv-socket.io-monitor.js https://api.pryv.com/lib-js/pryv-socket.io-monitor.js
curl -L -o pryv-socket.io-monitor.js.LICENSE.txt https://api.pryv.com/lib-js/pryv-socket.io-monitor.js.LICENSE.txt
```

Plotly is loaded from its CDN (`cdn.plot.ly`, version 4.3.1).


## Support and warranty

Pryv provides this software for educational and demonstration purposes with no support or warranty.
