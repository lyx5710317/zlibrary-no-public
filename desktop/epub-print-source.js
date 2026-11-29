import { parentPort, workerData } from 'node:worker_threads';
import { readEpubForPrint } from '../src/read-epub-export.js';

const { input, title, author, language } = workerData;
parentPort.postMessage(await readEpubForPrint(input, { title, author, language }));
