/**
 * Shader text that no browser and no driver has compiled before, for the same picture. A phone keeps what it has compiled, in the
 * browser and under it, by what the compiled text says: a comment would not do. So the fractions in the text are moved by less than
 * a picture shows, and its zeros by less than a number of a shader holds beside them.
 */
export function salted(code: string, salt: number): string {
  const share = 1 - 1e-6 - salt * 1e-4;
  const nothing = (1e-9 * (1 + salt)).toPrecision(9);
  return code.replace(/(?<![\w.])0\.(\d+)(?![\w.])/g, (text, digits: string) => (/^0+$/.test(digits) ? nothing : (Number(text) * share).toPrecision(9)));
}

/** From here on every shader of the device is new to it. */
export function saltShaders(device: GPUDevice, salt: number): void {
  const make = device.createShaderModule.bind(device);
  device.createShaderModule = (d) => make({ ...d, code: salted(d.code, salt) });
}
