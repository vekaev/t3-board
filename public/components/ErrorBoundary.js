import { Component, html } from '../vendor/htm-preact.js';

// Catches a crash in any component below it and offers a reload instead of a blank page.
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    console.error('t3-board crashed while drawing the page', error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return html`
      <div class="crash" role="alert">
        <h1>The board hit an error</h1>
        <p>Your sessions and notes are safe; only this page stopped drawing.</p>
        <pre>${String(error?.stack || error?.message || error)}</pre>
        <button class="btn btn-primary" onClick=${() => window.location.reload()}>Reload</button>
      </div>`;
  }
}
