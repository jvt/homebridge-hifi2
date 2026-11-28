// Runs the stand-in controller for local Homebridge testing: npm run fake -- [port]
import { FakeHiFi2 } from './fakeHiFi2.ts';

const fake = new FakeHiFi2();
const port = await fake.listen(Number(process.argv[2] ?? 2323));
console.log(`Fake Hi-Fi2 listening on 127.0.0.1:${port}`);
setInterval(() => {
  for (const { command } of fake.received.splice(0)) console.log(`* ${command}`);
}, 200);
