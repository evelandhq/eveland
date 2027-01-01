# Changelog

## [2.9.0](https://github.com/evelandhq/eveland/compare/eveland-v2.8.0...eveland-v2.9.0) (2027-01-01)


### Features

* host eve 1.33 ([#746](https://github.com/evelandhq/eveland/issues/746)) ([c60454d](https://github.com/evelandhq/eveland/commit/c60454d40fb1e338341ba1e6beea618e366901e8))

## [2.8.0](https://github.com/evelandhq/eveland/compare/eveland-v2.7.0...eveland-v2.8.0) (2026-12-26)


### Features

* host eve 1.28 ([#742](https://github.com/evelandhq/eveland/issues/742)) ([12140c5](https://github.com/evelandhq/eveland/commit/12140c544d62180680fe8f81c2a06dc4fe68830f))

## [2.7.0](https://github.com/evelandhq/eveland/compare/eveland-v2.6.1...eveland-v2.7.0) (2026-12-18)


### Features

* host eve 1.20 ([#737](https://github.com/evelandhq/eveland/issues/737)) ([5a95ee4](https://github.com/evelandhq/eveland/commit/5a95ee4417bb99c6fb4186186d4e229d7a96d180))

## [2.6.1](https://github.com/evelandhq/eveland/compare/eveland-v2.6.0...eveland-v2.6.1) (2026-12-11)


### Bug Fixes

* move every dependency to its latest release and inject workflow-world 2.1.2 ([#729](https://github.com/evelandhq/eveland/issues/729)) ([be4eb33](https://github.com/evelandhq/eveland/commit/be4eb337d10755101d14d7300ba7d1ccfb869712))

## [2.6.0](https://github.com/evelandhq/eveland/compare/eveland-v2.5.0...eveland-v2.6.0) (2026-12-11)


### Features

* host eve 1.11 ([#724](https://github.com/evelandhq/eveland/issues/724)) ([b37af43](https://github.com/evelandhq/eveland/commit/b37af4315bd285edfb0fe3c7c15d15998b0ae02a))

## [2.5.0](https://github.com/evelandhq/eveland/compare/eveland-v2.4.0...eveland-v2.5.0) (2026-12-04)


### Features

* host eve 1.9 ([#721](https://github.com/evelandhq/eveland/issues/721)) ([37f6e11](https://github.com/evelandhq/eveland/commit/37f6e1163fd8487f51184c5e4dfa0cc4a2c6e554))

## [2.4.0](https://github.com/evelandhq/eveland/compare/eveland-v2.3.0...eveland-v2.4.0) (2026-12-04)


### Features

* host eve 1.8 ([#718](https://github.com/evelandhq/eveland/issues/718)) ([e65d9ea](https://github.com/evelandhq/eveland/commit/e65d9ea6eff19be7cb936b00c8f49062a1023ce5))

## [2.3.0](https://github.com/evelandhq/eveland/compare/eveland-v2.2.0...eveland-v2.3.0) (2026-12-01)


### Features

* host eve 1.6 ([#716](https://github.com/evelandhq/eveland/issues/716)) ([a67d5c1](https://github.com/evelandhq/eveland/commit/a67d5c181c4c1954afe8932a86ad149016abff06))

## [2.2.0](https://github.com/evelandhq/eveland/compare/eveland-v2.1.0...eveland-v2.2.0) (2026-11-26)


### Features

* host eve 1.4 and 1.5 ([#711](https://github.com/evelandhq/eveland/issues/711)) ([dbaebb2](https://github.com/evelandhq/eveland/commit/dbaebb26685eddd7dc2f0a69dbae706d1d82e1d8))

## [2.1.0](https://github.com/evelandhq/eveland/compare/eveland-v2.0.0...eveland-v2.1.0) (2026-11-22)


### Features

* host eve 1.1 through 1.3 ([#708](https://github.com/evelandhq/eveland/issues/708)) ([02d076f](https://github.com/evelandhq/eveland/commit/02d076f8c4a0ac45ae8c55f8f5099a973d96d63b))

## [2.0.0](https://github.com/evelandhq/eveland/compare/eveland-v1.0.0...eveland-v2.0.0) (2026-11-17)


### Bug Fixes

* **eveland:** release eveland 2.0.0 to match the 2.0 platform ([#704](https://github.com/evelandhq/eveland/issues/704)) ([dbbf2ff](https://github.com/evelandhq/eveland/commit/dbbf2ff38f3e107feb3cc55a19e86d9ebc486115))

## [1.0.0](https://github.com/evelandhq/eveland/compare/eveland-v0.27.0...eveland-v1.0.0) (2026-11-16)


### ⚠ BREAKING CHANGES

* `GET /api/instance` returns `eve: { supportedRange, verifiedVersion }`. A build whose installed eve is outside the window fails. Releases built on eve release candidates are unsupported. The `eveland` package no longer accepts an eve release-candidate peer.

### Features

* gate eve on the build's installed version and accept ^1 ranges ([#653](https://github.com/evelandhq/eveland/issues/653)) ([ce71ab8](https://github.com/evelandhq/eveland/commit/ce71ab8faa6767c2c33735ca06f189d5b84468bb))
* refuse an eveland CLI whose major version differs from the platform's ([#682](https://github.com/evelandhq/eveland/issues/682)) ([980a333](https://github.com/evelandhq/eveland/commit/980a33363aa90533162918afc3e25b59b6e1ce44))


### Bug Fixes

* **eveland:** keep file memory across redeploys with a stable namespace ([#698](https://github.com/evelandhq/eveland/issues/698)) ([02f1b70](https://github.com/evelandhq/eveland/commit/02f1b70b8569c5760889aabb86c8b61faf7d3c1f))
* refuse unsupported eve layouts at preflight and list catalog agents by their built channels ([#661](https://github.com/evelandhq/eveland/issues/661)) ([3d3a46f](https://github.com/evelandhq/eveland/commit/3d3a46f4f5fda8d3e1155f9634f500c7c1d8f95b))


### Miscellaneous Chores

* start the 1.0 changelogs ([#697](https://github.com/evelandhq/eveland/issues/697)) ([3b84f9e](https://github.com/evelandhq/eveland/commit/3b84f9eb5fdf4065a7052f75f5446a8c74614112))

## Changelog

All notable changes to the `eveland` package are recorded here. It follows
[Semantic Versioning](https://semver.org/). Releases before 1.0.0 are listed on
[GitHub Releases](https://github.com/evelandhq/eveland/releases).
