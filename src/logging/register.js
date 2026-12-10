import { registerMongooseLogging } from './mongoose-plugin.js';

// Side-effect import: registers the global Mongoose logging plugin. Imported
// before any model so every schema compiled afterwards carries it.
registerMongooseLogging();
