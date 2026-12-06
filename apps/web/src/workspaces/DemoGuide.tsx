export const demoName = "Checkout recovery demo";
export const demoObjective = "Investigate a checkout slowdown and recover your work after an interruption.";

export function DemoGuide() {
  return <ol className="demo-steps">
    <li><strong>Make it yours.</strong> Continue into the Studio. Change a chart title or filter and add a note under Investigation notes.</li>
    <li><strong>Go offline.</strong> Choose Prepare offline and wait for Offline ready. In browser DevTools, open Network and select Offline.</li>
    <li><strong>Recover your work.</strong> Edit your notes, wait for Draft saved locally, then refresh. Open the notes again to check your edit.</li>
    <li><strong>Switch devices.</strong> Restore the connection and wait for zero pending changes. Sign in with the same account in another browser profile and open this workspace.</li>
    <li><strong>See what came back.</strong> Continue into the Studio and expand Field readback in the Recovery Inspector. Check the actual results for your chart and notes.</li>
  </ol>;
}
