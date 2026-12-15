// The bundled action catalog is read at run time from next to the compiled code.
import { copyFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
copyFileSync(path.join(root, 'src', 'catalog.json'), path.join(root, 'dist', 'catalog.json'));
