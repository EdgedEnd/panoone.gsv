# panoone.gsv

Google Street View panorama metadata and acquisition.

For [PanoOne](https://github.com/fanrj3/PanoOne) 0.7.0. This source ships with the desktop application. Use the built-in copy for legacy project compatibility.

Install from the Plugins page: `github:the-bluespace/panoone.gsv@v0.1.0`.
The release contains a portable `.panoplugin` and its SHA-256 checksum. These packages are not publisher-signed.

## Build

With Node.js 24+ and the PanoOne 0.7.0 checkout at `../PanoOne` (install its service dependencies first):

```sh
node ../PanoOne/scripts/plugins/update-files.mjs plugin
node ../PanoOne/scripts/plugins/pack-release.mjs .
```

The source in `plugin/` is also used for application builds. Packaging stages a separate copy under a temporary directory and writes release assets to `dist/`.
