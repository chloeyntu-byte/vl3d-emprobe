// EMprobe: magnetic field range, three-dimensional skin depth and keep-out check
// of the inductors and transformers in a layout. Front end only; everything is
// computed in a Web Worker of the page. Needs viewer 1.3 or later.
import { Session } from './session.js';

export const id = 'emprobe';
export const MODE_ID = 'emprobe';

export async function activate(api) {
  if (!api.passives || !api.tech || !api.ui.kit || !api.ui.tasks) throw new Error('EMprobe needs Layout 3D Viewer 1.3 or later');
  const session = new Session(api);
  api.modes.register({
    id: MODE_ID, title: 'EMprobe: field & skin depth', order: 20, requires: { layout: true },
    description: 'Magnetic field range, 3-D skin depth and keep-out check around inductors and transformers',
    activate: (ctx) => session.activate(ctx),
    deactivate: () => session.deactivate(),
    capture: () => session.capture(),
  });
  // Handle for scripts and tests: window.VL3D.extensions.get('emprobe').
  return Object.freeze({
    session,
    setSetting: (name, value) => session.set(name, value),
    setKeepOut: (patch) => session.setKeepOut(patch),
    keepOut: () => session.keepOut,
    keepOutRows: () => session.keepOutRows(),
    exportKeepOut: (format) => session.exportKeepOut(format),
    state: () => session.state(),
    idle: async () => {
      for (let running = null; running !== session.updating;) { running = session.updating; await running; await session.checking; await Promise.all((session.volumes || []).map((v) => v.pending)); }
      return session.state();
    },
  });
}
