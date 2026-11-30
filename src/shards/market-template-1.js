import { emitSlot } from '../shard-emitter.js';

export const emit = (payload) => emitSlot(1, { payload });
