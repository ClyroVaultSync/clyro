import { buildApp } from './app';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 47821;

buildApp().listen({ port: PORT }, (err, address) => {
  if (err) {
    console.error(err);
    process.exit(1);
  }
  // The Windows tray app (packaging/windows/ClyroSync.cs) watches for this line to show "Running".
  console.log(`Server listening at ${address}`);
});
