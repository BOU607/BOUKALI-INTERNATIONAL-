/**
 * Hash an administrator password with bcrypt cost 12.
 *
 * Run it from a terminal so the password is typed, not passed as an argument:
 *   node scripts/hash-admin-password.mjs
 *
 * The password is not echoed, stored in the command line, or written to a file.
 * Only the hash is printed. Put that hash in the server-only ADMIN_PASSWORD_HASH
 * variable. Do not commit it.
 */
import { hash } from "bcryptjs";

const COST = 12;

if (!process.stdin.isTTY) {
  console.error("Type the password in a terminal. Do not pass it as an argument or through a pipe.");
  process.exit(1);
}

const password = await readHidden("Administrator password: ");
if (password.length === 0) {
  console.error("No password was entered.");
  process.exit(1);
}
if (Buffer.byteLength(password, "utf8") > 72) {
  console.error("The password is longer than 72 bytes, so it cannot be stored without truncation.");
  process.exit(1);
}

process.stdout.write(await hash(password, COST));
process.stdout.write("\n");

function readHidden(prompt) {
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    const chars = [];
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const onData = (key) => {
      if (key === "\u0003") {
        process.stdin.setRawMode(false);
        process.exit(1);
      }
      if (key === "\r" || key === "\n") {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.off("data", onData);
        process.stdout.write("\n");
        resolve(chars.join(""));
        return;
      }
      if (key === "\u007f" || key === "\b") {
        chars.pop();
        return;
      }
      chars.push(key);
    };
    process.stdin.on("data", onData);
  });
}
