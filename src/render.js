'use strict';
// Renders EJS templates from the bundled src/views.generated.js (no filesystem access needed).
const ejs = require('ejs');
const views = require('./views.generated');

const compiled = new Map();
function compile(name) {
  if (compiled.has(name)) return compiled.get(name);
  if (views[name] === undefined) throw new Error(`Template not found: ${name}`);
  const fn = ejs.compile(views[name], {
    filename: `/views/${name}.ejs`,
    // Includes are written relative to the including file ('partials/x', '../partials/x', or 'x' inside partials/).
    includer: (originalPath) => {
      const key = String(originalPath).replace(/\\/g, '/').replace(/^(\.\.\/)+/, '').replace(/^\.\//, '').replace(/\.ejs$/, '');
      const hit = views[key] !== undefined ? key : views['partials/' + key] !== undefined ? 'partials/' + key : null;
      if (!hit) throw new Error(`Included template not found: ${originalPath}`);
      return { filename: `/views/${hit}.ejs`, template: views[hit] };
    },
  });
  compiled.set(name, fn);
  return fn;
}
const render = (name, data) => compile(name)(data);
module.exports = { render };
