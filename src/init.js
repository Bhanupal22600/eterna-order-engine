
import { Database } from "sqlite3";

const db = new Database("data.db");
db.serialize(()=>{
  db.run("DROP TABLE IF EXISTS trades");
  db.run("DROP TABLE IF EXISTS orders");
});
console.log("Database reset.");
