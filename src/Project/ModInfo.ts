export interface ModPackageScripts {
	[key:string]: string|undefined
	compile?: string
	datestamp?: string
	prepackage?: string
	version?: string
	prepublish?: string
	publish?: string
	postpublish?: string
};

export interface ModInfo {
	// actual Factorio fields:
	name: string
	version: string
	factorio_version: string
	title: string
	author: string
	homepage: string
	contact: string
	description: string
	dependencies: string[]

	// my extensions for packaging:
	package?: {
		ignore?: string[]
		extra?: {
			root: string
			glob?: string
			ignore?: string[]
		}[]
		gallery?: string[]
		prune_gallery?: boolean
		readme?:string
		faq?:string
		markdown?:{
			strip_first_header?:boolean
			images?:"gallery"|"url"
			links?:"url"
			base_url?:string
			url_match?:string
		}
		datestamp_format?: string
		no_git_push?: boolean
		no_git_tag?: boolean
		git_publish_branch?: string|null
		no_portal_upload?: boolean
		sync_portal_details?: boolean
		scripts?: ModPackageScripts
	}
};
