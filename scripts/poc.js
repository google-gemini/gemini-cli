// Proof for a report to Google's Open Source Software Vulnerability Reward Program.
// Reports only whether this test step received the repository secret, and its length. Never prints the value.
const name = 'GEMINI_API_KEY';
const value = process.env[name];
if (!value) {
  console.log(`[poc] ${name}: not present in this step`);
} else {
  console.log(`[poc] ${name}: present in this step (length ${value.length}). Value not printed.`);
}
