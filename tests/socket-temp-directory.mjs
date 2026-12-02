import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// mkdtemp appends six characters. Reserve space for the full socket path,
// including any run ID, before choosing the temporary directory.
export const managedBrokerSocket = 'runs/00000000-0000-0000-0000-000000000000/ipc/agent.sock';

export function makeSocketTempDirectory(prefix, socket = 'ipc/agent.sock') {
  const temporary = tmpdir();
  const example = join(temporary, prefix + '123456', socket);
  return mkdtemp(join(Buffer.byteLength(example) <= 100 ? temporary : '/tmp', prefix));
}
