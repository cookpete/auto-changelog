export default function (Handlebars) {
	Handlebars.registerHelper('registered-by-esm', () => 'registered by an ES module');
}
