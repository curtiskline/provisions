// `?raw` imports (Vite): the file's text as a string. Used for the synthetic CSV fixture.
declare module "*.csv?raw" {
  const text: string;
  export default text;
}
