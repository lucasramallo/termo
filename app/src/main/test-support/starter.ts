// Stands for the app: starts the engine, tells its pid and stays running.
import { ensureDaemon } from '../daemon-process'

const client = await ensureDaemon({ binary: process.argv[2]!, env: process.env })
console.log(client.pid)
