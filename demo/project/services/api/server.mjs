// Tiny demo API: node services/api/server.mjs, then curl localhost:4123
import { createServer } from "node:http";
createServer((_, res) => res.end("demo api ok\n")).listen(4123, "127.0.0.1");
