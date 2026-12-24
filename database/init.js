const { initializeDatabase, DB_PATH } = require('./db');

initializeDatabase();
console.log(`Database TV Maluku Online berhasil diinisialisasi di: ${DB_PATH}`);
