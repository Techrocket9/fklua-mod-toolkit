#!/bin/bash
set -xeuo pipefail
# Releases of this fork are manual: authenticate to npm and the marketplace yourself
# (`npm login techrocket9`, `npx vsce login techrocket9`) before running this script.

# Fail before anything is mutated. Everything below tags, bumps and commits, and
# an unauthenticated run would do all of that and then stop at `npm publish`.
npm whoami >/dev/null

npm pack
VERSION=`jq -r .version package.json`
git tag -a "$VERSION" -F - <<TAG_EOF
$VERSION
$(sed -n '/## '"$VERSION"'/,/##/{ /##/!p }' CHANGELOG.md)
TAG_EOF
git fetch . next:current
npm version patch --git-tag-version=false
NEWVERSION=`jq -r .version package.json`
sed -i '/## '"$VERSION"'/i \## '"$NEWVERSION"'\n' CHANGELOG.md
git add package.json package-lock.json CHANGELOG.md
git commit -m "moved to $NEWVERSION"

npm publish "./fklua-mod-toolkit-$VERSION.tgz"
npx vsce publish --packagePath "./fklua-mod-toolkit-$VERSION.vsix"
git push self "$VERSION" next current
git push origin "$VERSION" next current
