import html from './main.html';

@Container(html)
export class Main {
    items: string[] = [];
    flag: boolean = false;

    save(): void {
    }
}
