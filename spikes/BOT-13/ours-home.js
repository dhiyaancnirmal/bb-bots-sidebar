const scheme = globalThis.SCHEME || "light";
await p.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
const [proj, tid] = ids["Plan the empty state"].split("/");
await open(`/projects/${proj}/threads/${tid}`);
await shot(`home-thread-${scheme}`);
// Click the Orion bot row: what does clicking a bot do today?
await p.evaluate(() => { const b = [...document.querySelectorAll("button.agent-row")].find(b => /Orion/.test(b.innerText)); b && b.click(); });
await settle();
await shot(`bot-click-${scheme}`);
await open(`/plugins/bots-sidebar/bots/${bots["Orion"]}`);
await shot(`bot-page-${scheme}`);
return p.url();
