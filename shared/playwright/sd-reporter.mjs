import fs from 'node:fs';
import path from 'node:path';

export default class ServiceDeckPlaywrightReporter {
  constructor(options = {}) {
    this.outputFile = options.outputFile;
    this.executedAssertions = 0;
    this.passedAssertions = 0;
    this.failedAssertions = 0;
    this.assertionTitles = [];
  }

  onStepEnd(_test, _result, step) {
    if (step && step.category === 'expect') {
      this.executedAssertions += 1;
      if (step.error) {
        this.failedAssertions += 1;
      } else {
        this.passedAssertions += 1;
      }
      if (this.assertionTitles.length < 100 && step.title) {
        this.assertionTitles.push(String(step.title));
      }
    }
  }

  onEnd() {
    if (!this.outputFile) return;
    try {
      fs.mkdirSync(path.dirname(this.outputFile), { recursive: true });
      fs.writeFileSync(
        this.outputFile,
        JSON.stringify(
          {
            executedAssertions: this.executedAssertions,
            passedAssertions: this.passedAssertions,
            failedAssertions: this.failedAssertions,
            assertionTitles: this.assertionTitles,
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch {
      // ignore report write error
    }
  }
}
