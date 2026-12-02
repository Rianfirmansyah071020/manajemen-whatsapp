function waitDrainOrClose(res) {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
      resolve(ok);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

/**
 * Stream CSV lines from a synchronous SQLite statement iterator with backpressure,
 * disconnect detection, and guaranteed cursor cleanup via iterator.return().
 */
async function streamCsvExport(res, { iterator, headerLine, batchSize = 250, formatBatch } = {}) {
  let clientClosed = false;
  const onClose = () => {
    clientClosed = true;
  };
  res.on('close', onClose);

  try {
    res.write(headerLine);
    let batch = [];
    for (const row of iterator) {
      if (clientClosed || res.destroyed || res.writableEnded) break;
      batch.push(row);
      if (batch.length >= batchSize) {
        const lines = await formatBatch(batch);
        batch = [];
        if (lines && lines.length > 0) {
          const payload = `${lines.join('\r\n')}\r\n`;
          if (!res.write(payload)) {
            const canContinue = await waitDrainOrClose(res);
            if (!canContinue) break;
          }
        }
      }
    }
    if (!clientClosed && !res.destroyed && !res.writableEnded && batch.length > 0) {
      const lines = await formatBatch(batch);
      if (lines && lines.length > 0) {
        const payload = `${lines.join('\r\n')}\r\n`;
        if (!res.write(payload)) {
          await waitDrainOrClose(res);
        }
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    res.off('close', onClose);
    if (iterator && typeof iterator.return === 'function') {
      try {
        iterator.return();
      } catch {
        // Ignore already-closed SQLite statement iterators.
      }
    }
  }
}

module.exports = {
  streamCsvExport,
};
