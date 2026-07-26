<!--
Vendored into hearthbay — provenance
====================================
  upstream : https://github.com/mrdoob/three.js
  release  : three r160  (npm `three@0.160.0`)
  fetched  : npm pack three@0.160.0
  tarball  : three-0.160.0.tgz
             sha256 1ee2f935c4f555814b388e87b5ef78a44856bd2e9d0feb88643a6e193fb42856

Every file under this directory is copied byte-for-byte and unmodified out of
that tarball. The mapping is `examples/jsm/` -> `addons/` (the same rewrite the
upstream importmap convention uses), so `three/addons/loaders/X.js` here is
`examples/jsm/loaders/X.js` there:

  three.module.min.js                  <- build/three.module.min.js
  addons/controls/OrbitControls.js     <- examples/jsm/controls/OrbitControls.js
  addons/loaders/STLLoader.js          <- examples/jsm/loaders/STLLoader.js
  addons/loaders/OBJLoader.js          <- examples/jsm/loaders/OBJLoader.js
  addons/loaders/PLYLoader.js          <- examples/jsm/loaders/PLYLoader.js
  addons/loaders/3MFLoader.js          <- examples/jsm/loaders/3MFLoader.js
  addons/loaders/GLTFLoader.js         <- examples/jsm/loaders/GLTFLoader.js
  addons/utils/BufferGeometryUtils.js  <- examples/jsm/utils/BufferGeometryUtils.js   (GLTFLoader dep)
  addons/libs/fflate.module.js         <- examples/jsm/libs/fflate.module.js          (3MFLoader dep)

sha256, so a bump can be diffed rather than eyeballed:

  3e690ac7d180b0aadf0891bea39eec643e29e2d3e75c99b18689518665f69ba6  three.module.min.js
  5a44a9e86a2a0fb11933eed69bc2cd33c76a496854c1aed6ed776efa87d7b064  addons/controls/OrbitControls.js
  896d006a48b8f125385a485ccae154dadee801a953f0b45ceffe7ddd8a29ca93  addons/loaders/STLLoader.js
  022e0334f837c60506276e136faf3e54b21b20aea672eed4a0c50651d4fc0a5d  addons/loaders/OBJLoader.js
  5b1f81016923481f66e3cd70cbbdfbe6742e60ae51839bccd8e4a8f7d616db9d  addons/loaders/PLYLoader.js
  ab87d6b14e4bfd3290348c0d16a924d44aa44d555f720df9e9d5bd5389fa59ca  addons/loaders/3MFLoader.js
  d073b438e6a07e1359741dd5d6c76c953420cc0d4fd84eb1bdde94315540e6a3  addons/loaders/GLTFLoader.js
  9be041e96308775d00e2695cc607645b9a9b64fd7c0e759dd8f7c00a8d92becb  addons/utils/BufferGeometryUtils.js
  5686c3d02432a47d8e31f16cabc2d725bbf4531a3abb37cc6fd00142256e3730  addons/libs/fflate.module.js

To re-verify or bump: `npm pack three@0.160.0` (or the new version), extract,
and copy the files above into place. Addon APIs drift between revisions, so the
addons MUST come from the same release as `three.module.min.js` — mixing a newer
loader with this core is the failure mode to watch for.

The addon sources carry no licence banner of their own (only the minified core
does), which is why this file ships alongside them: it is the notice the MIT
licence requires to accompany a distribution.
-->

# three.js License and Copyright Notices

## three.js

```text
The MIT License

Copyright © 2010-2023 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Third-party works redistributed inside three.js

- **fflate** 0.6.9 by Arjun Barrett (`addons/libs/fflate.module.js`), licensed
  under the MIT License — https://github.com/101arrowz/fflate. Vendored by
  three.js itself as `examples/jsm/libs/fflate.module.js`; it is the ZIP reader
  `3MFLoader` needs, since a `.3mf` is an OPC (zip) container. The file keeps its
  own `/*! … Licensed under MIT … */` banner.
