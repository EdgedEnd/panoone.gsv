# panoone.gsv

Google Street View panorama metadata and acquisition.

For [PanoOne](https://github.com/fanrj3/PanoOne) 0.7.0. This source ships with the desktop application. Use the built-in copy for legacy project compatibility.

To install the v0.1.0 release, enter `github:the-bluespace/panoone.gsv@v0.1.0` on the Plugins page.
The release contains a portable `.panoplugin` and its SHA-256 checksum. These packages are not publisher-signed.

## Download settings

Starting with plugin version 0.1.1, `contributes.sources[].acquireSettings` points to
[download-settings.json](plugin/download-settings.json). In manual mode, choose an integer
`zoom` level from 1 to 5. The default is 3. Automatic mode selects the level from the
available panorama sizes and requested output dimensions.

For both project and ID downloads, pass the level in `acquireSettings.plugin.zoom`.
The [image plan](plugin/image-plan.json) reads `settings.plugin.zoom` and accepts
`settings.zoom` from earlier clients. Collection options remain in
[collection-settings.json](plugin/collection-settings.json).

## Build

With Node.js 24+ and the PanoOne 0.7.0 checkout at `../PanoOne` (install its service dependencies first):

```sh
node ../PanoOne/scripts/plugins/update-files.mjs plugin
node ../PanoOne/scripts/plugins/pack-release.mjs .
```

The source in `plugin/` is also used for application builds. Packaging stages a separate copy under a temporary directory and writes release assets to `dist/`.
