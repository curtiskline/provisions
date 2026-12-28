// `?raw` imports (Vite): the file's text as a string. Used for the synthetic CSV fixture and the frozen export files.
declare module "*.csv?raw" {
  const text: string;
  export default text;
}

// The frozen export fixtures, read as text so the tests send exactly what the files hold.
declare module "*.json?raw" {
  const text: string;
  export default text;
}
