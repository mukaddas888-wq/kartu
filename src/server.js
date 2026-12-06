import http from 'node:http';
import { handle } from './app.js';
import { config } from './config.js';

http.createServer(handle).listen(config.port, () => console.log(`KARTU → http://localhost:${config.port}  (BILLING_ENABLED=${config.billingEnabled})`));
