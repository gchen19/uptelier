'use strict';

// ~/.uptelier: the daemon's token, the terminals' titles, the phones' push keys.
//
// Needs nothing but Node: hooks, the staged daemon and scripts that run without
// node_modules load it.

const os = require('os');
const path = require('path');

const stateHome = (home = os.homedir()) => path.join(home, '.uptelier');

module.exports = { stateHome };
