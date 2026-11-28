for (const scheme of ["light", "dark"]) {
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  await p.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
  await open(`/`);
  await shot(`phone-home-${scheme}`);
  // Open the drawer if the sidebar is hidden.
  await p.mouse.click(24, 24);
  await sleep(1200);
  await shot(`phone-drawer-${scheme}`);
}
return "ok";
